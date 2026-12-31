import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Db, newId, newSecret, now, sha256 } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { notFound } from '../errors';
import { mailDomain, signatureOf } from '../notifications/outbox';
import { Access, InOrg, Needs } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { defaultTemplates, templateIds } from '../orgs/defaults';
import { cursorQuery, line } from '../validation';
import type { CursorQuery } from '../validation';

const minutes = z.number().int().min(1).max(200_000);
const target = z.object({ firstResponse: minutes, resolution: minutes });
const sla = z.object({
  targets: z.object({
    low: target,
    normal: target,
    high: target,
    urgent: target,
  }),
  warnAtPercent: z.number().int().min(1).max(99),
  escalateToAdmins: z.boolean(),
});
const automation = z.object({
  assignment: z.enum(['off', 'round_robin', 'load_based']),
  autoCloseDays: z.number().int().min(1).max(365),
});
const emailSettings = z.object({
  signature: z.string().trim().max(2000),
  templates: z
    .array(
      z.object({
        id: z.enum(templateIds),
        subject: line(200),
        body: z.string().trim().min(1).max(10_000),
      }),
    )
    .length(templateIds.length)
    .refine((all) => new Set(all.map((t) => t.id)).size === all.length, {
      message: 'Send each template once.',
    }),
});
const newKey = z.object({ name: line(100) });

@Controller('orgs/:org')
export class SettingsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
  ) {}

  private save(
    { org, user }: Ctx,
    columns: Record<string, unknown>,
    action: string,
    what: string,
  ) {
    return this.db.batch([
      this.db.sql(
        `update organizations set ${Object.keys(columns)
          .map((c) => `${c} = ?`)
          .join(', ')} where id = ?`,
        ...Object.values(columns),
        org.id,
      ),
      this.db.audit(org.id, user.name, action, what),
    ]);
  }

  @Access('staff')
  @Get('sla-policy')
  sla(@InOrg() { org }: Ctx) {
    return org.sla;
  }

  @Access('admin')
  @Needs('sla')
  @Put('sla-policy')
  async saveSla(
    @InOrg() ctx: Ctx,
    @Body({ schema: sla }) input: z.infer<typeof sla>,
  ) {
    await this.save(
      ctx,
      { sla_policy: JSON.stringify(input) },
      'Changed SLA targets',
      'SLA policy',
    );
  }

  @Access('admin')
  @Get('automation-settings')
  automation(@InOrg() { org }: Ctx) {
    return org.automation;
  }

  @Access('admin')
  @Needs('automation')
  @Put('automation-settings')
  async saveAutomation(
    @InOrg() ctx: Ctx,
    @Body({ schema: automation }) input: z.infer<typeof automation>,
  ) {
    await this.save(
      ctx,
      { automation: JSON.stringify(input) },
      'Changed automation settings',
      'Automatic assignment',
    );
  }

  @Access('admin')
  @Get('email-settings')
  async email(@InOrg() { org }: Ctx) {
    const received = await this.db.first(
      `select 1 from tickets where organization_id = ? and channel = 'email' limit 1`,
      org.id,
    );
    return {
      inboundAddress: `${org.slug}@${mailDomain(this.env)}`,
      // An email that became a ticket is the proof that emails arrive.
      forwardingVerified: received !== null,
      signature: signatureOf(org),
      templates: org.templates,
    };
  }

  @Access('admin')
  @Put('email-settings')
  async saveEmail(
    @InOrg() ctx: Ctx,
    @Body({ schema: emailSettings }) input: z.infer<typeof emailSettings>,
  ) {
    const templates = defaultTemplates.map(({ id, name }) => ({
      name,
      ...input.templates.find((t) => t.id === id)!,
    }));
    await this.save(
      ctx,
      {
        email_signature: input.signature,
        email_templates: JSON.stringify(templates),
      },
      'Changed email settings',
      'Signature and templates',
    );
  }

  @Access('admin')
  @Get('api-keys')
  apiKeys(@InOrg() { org }: Ctx) {
    return this.db.all(
      `select id, name, prefix, created_at as createdAt, last_used_at as lastUsedAt from api_keys
      where organization_id = ? order by rowid`,
      org.id,
    );
  }

  /** The key itself is in this answer only: the database keeps its hash. */
  @Access('admin')
  @Needs('api')
  @Post('api-keys')
  async createKey(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: newKey }) { name }: z.infer<typeof newKey>,
  ) {
    const secret = `sk_${newSecret()}`;
    const key = {
      id: newId(),
      name,
      prefix: secret.slice(0, 14),
      createdAt: now(),
      lastUsedAt: null,
    };
    await this.db.batch([
      this.db.sql(
        'insert into api_keys (id, organization_id, name, prefix, key_hash, created_at) values (?, ?, ?, ?, ?, ?)',
        key.id,
        org.id,
        name,
        key.prefix,
        await sha256(secret),
        key.createdAt,
      ),
      this.db.audit(org.id, user.name, 'Created an API key', name),
    ]);
    return { ...key, secret };
  }

  @Access('admin')
  @Delete('api-keys/:id')
  async revokeKey(@InOrg() { org, user }: Ctx, @Param('id') keyId: string) {
    const key = await this.db.first<{ name: string }>(
      'delete from api_keys where organization_id = ? and id = ? returning name',
      org.id,
      keyId,
    );
    if (!key) return notFound('API key');
    await this.db
      .audit(org.id, user.name, 'Revoked an API key', key.name)
      .run();
  }

  @Access('admin')
  @Needs('audit_log')
  @Get('audit-logs')
  auditLogs(
    @InOrg() { org }: Ctx,
    @Query({ schema: cursorQuery }) { cursor }: CursorQuery,
  ) {
    return this.db.page(
      'select id, actor, action, target, created_at as createdAt from audit_logs where organization_id = ?',
      [org.id],
      cursor,
    );
  }
}

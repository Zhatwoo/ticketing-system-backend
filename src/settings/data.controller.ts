import { Body, Controller, Delete, Get } from '@nestjs/common';
import { z } from 'zod';
import { Db, now } from '../db';
import { fail } from '../errors';
import { Access, InOrg, WhileSuspended } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { OrgsService } from '../orgs/orgs.service';
import { attachmentUrl } from '../tickets/tickets.service';

const TABLES = [
  'contacts',
  'client_companies',
  'teams',
  'categories',
  'tags',
  'custom_fields',
  'canned_replies',
  'holidays',
  'views',
  'automation_rules',
  'webhooks',
  'article_categories',
  'articles',
  'tickets',
  'ticket_messages',
  'ticket_events',
  'ticket_links',
  'attachments',
  'invitations',
  'api_keys',
  'invoices',
  'audit_logs',
] as const;
/** Whoever has one of these can write to a ticket, join the company or use its API. */
const SECRETS = new Set(['reply_token', 'token_hash', 'key_hash']);

const confirmation = z.object({ slug: z.string().max(50) });

/** The owner's copy of the company's data, and the end of it (RA 10173). */
@Access('owner')
@Controller('orgs/:org')
export class DataController {
  constructor(
    private readonly db: Db,
    private readonly orgs: OrgsService,
  ) {}

  // shortcut: built in memory, write it to R2 in parts when a company passes about 50 MB of text
  @Get('export')
  async export(@InOrg() { org, user }: Ctx) {
    const [members, ...lists] = await Promise.all([
      this.db.all(
        `select u.id, u.name, u.email, m.role, m.is_active from memberships m join "user" u on u.id = m.user_id
        where m.organization_id = ?`,
        org.id,
      ),
      ...TABLES.map((table) =>
        this.db.all<Record<string, unknown>>(
          `select * from ${table} where organization_id = ?`,
          org.id,
        ),
      ),
    ]);
    await this.db
      .audit(org.id, user.name, 'Exported all company data', org.name)
      .run();
    return {
      exportedAt: now(),
      company: org,
      members,
      ...Object.fromEntries(
        TABLES.map((table, i) => [
          table,
          lists[i].map((row) => ({
            ...Object.fromEntries(
              Object.entries(row).filter(([column]) => !SECRETS.has(column)),
            ),
            ...(table === 'attachments' && {
              url: attachmentUrl(org.slug, row.id as string),
            }),
          })),
        ]),
      ),
    };
  }

  @WhileSuspended()
  @Delete()
  async remove(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: confirmation }) { slug }: z.infer<typeof confirmation>,
  ) {
    if (slug !== org.slug)
      fail(400, 'invalid_input', `Type ${org.slug} to delete this company.`);
    await this.orgs.remove(org, user.name);
  }
}

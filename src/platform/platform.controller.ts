import { Body, Controller, Get, Param, Patch, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import type { User } from '../auth/auth.guard';
import { invoiceColumns, monthStart } from '../billing/billing.controller';
import { Db, now } from '../db';
import { notFound } from '../errors';
import { Outbox } from '../notifications/outbox';
import { Access } from '../orgs/access';
import { DAY, PAID_DAYS, TRIAL_DAYS, features } from '../orgs/defaults';
import { cursorQuery } from '../validation';
import type { CursorQuery } from '../validation';

const suspension = z.object({ suspended: z.boolean() });
const planChanges = z
  .object({
    /** In centavos. */
    monthlyPrice: z.number().int().min(100).max(100_000_000).nullable(),
    agentLimit: z.number().int().min(1).max(100_000).nullable(),
    features: z.array(z.enum(features)),
  })
  .partial();

/** For the people who run SISTEAM. The first one is added by hand, see README.md. */
@Access('platform')
@Controller('platform')
export class PlatformController {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
  ) {}

  @Get('summary')
  summary() {
    return this.db.first(
      `select count(*) as organizations,
        coalesce(sum(o.status in ('active', 'past_due')), 0) as activeSubscriptions,
        coalesce(sum(case when o.status in ('active', 'past_due') then p.monthly_price end), 0) as monthlyRevenue
      from organizations o join plans p on p.id = o.plan`,
    );
  }

  @Get('organizations')
  organizations() {
    return this.db.all(
      `select o.id, o.name, o.slug, o.plan, o.status, o.created_at as createdAt,
        (select count(*) from memberships m where m.organization_id = o.id and m.is_active = 1
          and m.role in ('owner', 'admin', 'agent')) as agents,
        (select count(*) from tickets t where t.organization_id = o.id and t.created_at >= ?) as ticketsThisMonth
      from organizations o order by o.created_at desc, o.id`,
      monthStart('Asia/Manila'),
    );
  }

  @Patch('organizations/:id')
  async suspend(
    @CurrentUser() user: User,
    @Param('id') organizationId: string,
    @Body({ schema: suspension }) { suspended }: z.infer<typeof suspension>,
  ) {
    const org = await this.db.first<{ name: string }>(
      'select name from organizations where id = ?',
      organizationId,
    );
    if (!org) return notFound('company');
    await this.db.batch([
      suspended
        ? this.db.sql(
            `update organizations set status = 'suspended' where id = ?`,
            organizationId,
          )
        : // Without a new end date the cron would suspend a company whose time ran out again.
          this.db.sql(
            `update organizations set status = case plan when 'trial' then 'trialing' else 'active' end,
              ends_at = case when ends_at > ?2 then ends_at else ?2 + (case plan when 'trial' then ?3 else ?4 end) end
            where id = ?1 and status = 'suspended'`,
            organizationId,
            now(),
            TRIAL_DAYS * DAY,
            PAID_DAYS * DAY,
          ),
      this.db.audit(
        null,
        user.name,
        suspended ? 'Suspended a company' : 'Reactivated a company',
        org.name,
      ),
    ]);
    this.outbox.refresh(organizationId);
  }

  @Patch('plans/:id')
  async updatePlan(
    @CurrentUser() user: User,
    @Param('id') planId: string,
    @Body({ schema: planChanges }) input: z.infer<typeof planChanges>,
  ) {
    const plan = await this.db.first<{ name: string }>(
      'select name from plans where id = ?',
      planId,
    );
    if (!plan) return notFound('plan');
    const columns = Object.entries({
      monthly_price: input.monthlyPrice,
      agent_limit: input.agentLimit,
      features: input.features && JSON.stringify([...new Set(input.features)]),
    }).filter(([, value]) => value !== undefined);
    if (!columns.length) return;
    await this.db.batch([
      this.db.sql(
        `update plans set ${columns.map(([c]) => `${c} = ?`).join(', ')} where id = ?`,
        ...columns.map(([, value]) => value),
        planId,
      ),
      this.db.audit(null, user.name, 'Changed a plan', plan.name),
    ]);
  }

  @Get('invoices')
  invoices() {
    return this.db.all(
      `select ${invoiceColumns} from invoices order by created_at desc, id limit 500`,
    );
  }

  @Get('audit-logs')
  auditLogs(@Query({ schema: cursorQuery }) { cursor }: CursorQuery) {
    return this.db.page(
      'select id, actor, action, target, created_at as createdAt from audit_logs where organization_id is null',
      [],
      cursor,
    );
  }
}

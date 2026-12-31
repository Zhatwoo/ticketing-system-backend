import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../auth/auth.guard';
import { instant, localDate } from '../business-time';
import { Db, now } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { fail } from '../errors';
import { Outbox } from '../notifications/outbox';
import { Access, InOrg, WhileSuspended } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { DAY, KEEP_DAYS, PAID_DAYS } from '../orgs/defaults';
import {
  createCheckout,
  describeMethod,
  isFromPayMongo,
  methods,
} from './paymongo';
import type { PayMongoEvent } from './paymongo';

const choice = z.object({
  plan: z.enum(['starter', 'pro', 'business']),
  method: z.enum(methods),
});

export const planColumns = `id, name, monthly_price as monthlyPrice, agent_limit as agentLimit, description, features`;
export const invoiceColumns = `id, organization_name as organizationName, plan, amount, method, status,
  created_at as createdAt, receipt_url as receiptUrl`;
export const monthStart = (timezone: string) =>
  instant(timezone, `${localDate(timezone, now()).slice(0, 7)}-01`);

@Controller()
export class BillingController {
  private readonly log = new Logger(BillingController.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
    private readonly outbox: Outbox,
  ) {}

  @Public()
  @Get('plans')
  async plans() {
    const plans = await this.db.all<{ features: string }>(
      `select ${planColumns} from plans order by rowid`,
    );
    return plans.map((p) => ({
      ...p,
      features: JSON.parse(p.features) as string[],
    }));
  }

  @Access('owner')
  @Get('orgs/:org/billing')
  async get(@InOrg() { org }: Ctx) {
    const [usage, invoices, last] = await Promise.all([
      this.db.first<{ agents: number; tickets: number }>(
        `select (select count(*) from memberships where organization_id = ?1 and is_active = 1
            and role in ('owner', 'admin', 'agent')) as agents,
          (select count(*) from tickets where organization_id = ?1 and created_at >= ?2) as tickets`,
        org.id,
        monthStart(org.timezone),
      ),
      this.db.all(
        `select ${invoiceColumns} from invoices where organization_id = ? order by created_at desc, id limit 100`,
        org.id,
      ),
      this.db.first(
        `select method as type, method_label as label from invoices where organization_id = ? and status = 'paid'
        order by created_at desc limit 1`,
        org.id,
      ),
    ]);
    return {
      plan: org.plan,
      status: org.status,
      endsAt: org.endsAt,
      usage: {
        agents: usage!.agents,
        agentLimit: org.agentLimit,
        ticketsThisMonth: usage!.tickets,
      },
      paymentMethod: last,
      invoices,
    };
  }

  /** Nothing changes here: only the webhook below, after PayMongo has the money, starts the plan. */
  @Access('owner')
  @WhileSuspended()
  @Post('orgs/:org/billing/subscribe')
  async subscribe(
    @InOrg() { org }: Ctx,
    @Body({ schema: choice }) input: z.infer<typeof choice>,
  ) {
    const plan = await this.db.first<{ name: string; price: number | null }>(
      'select name, monthly_price as price from plans where id = ?',
      input.plan,
    );
    // The page then says that payments are not connected yet.
    if (!this.env.PAYMONGO_SECRET_KEY || !plan?.price)
      return { checkoutUrl: null };
    try {
      return {
        checkoutUrl: await createCheckout(this.env.PAYMONGO_SECRET_KEY, {
          name: `SISTEAM ${plan.name}, ${PAID_DAYS} days`,
          amount: plan.price,
          method: input.method,
          returnTo: `${this.env.WEB_ORIGIN}/app/${org.slug}/settings/billing`,
          metadata: { organizationId: org.id, plan: input.plan },
        }),
      };
    } catch (error) {
      this.log.error(String(error));
      return fail(
        502,
        'payment_unavailable',
        'The payment page could not be opened. Please try again.',
      );
    }
  }

  @Access('owner')
  @WhileSuspended()
  @Post('orgs/:org/billing/cancel')
  async cancel(@InOrg() { org, user }: Ctx) {
    if (org.status === 'cancelled') return;
    // Cancelling would otherwise open a suspended company again.
    if (org.status === 'suspended')
      fail(
        409,
        'not_active',
        'This company is suspended, so there is no active plan to cancel.',
      );
    await this.db.batch([
      this.db.sql(
        `update organizations set status = 'cancelled', ends_at = ? where id = ?`,
        now() + KEEP_DAYS * DAY,
        org.id,
      ),
      this.db.audit(org.id, user.name, 'Cancelled the subscription', org.name),
    ]);
  }

  @Public()
  @HttpCode(200)
  @Post('webhooks/paymongo')
  async paid(
    @Req() request: RawBodyRequest<Request>,
    @Headers('paymongo-signature') signature?: string,
  ) {
    const secret = this.env.PAYMONGO_WEBHOOK_SECRET;
    const raw = request.rawBody;
    if (!secret || !raw || !isFromPayMongo(signature, raw, secret))
      return fail(401, 'unauthorized', 'The signature is not correct.');

    const { data: event } = JSON.parse(raw.toString()) as PayMongoEvent;
    if (event.attributes.type !== 'checkout_session.payment.paid') return;
    const { metadata, payments = [] } = event.attributes.data.attributes;
    const payment = payments.find((p) => p.attributes.status === 'paid');
    const plan = choice.shape.plan.safeParse(metadata?.plan);
    const org = await this.db.first<{ name: string }>(
      'select name from organizations where id = ?',
      metadata?.organizationId ?? '',
    );
    if (!payment || !plan.success || !org) {
      // Trying again would not help, so PayMongo still gets a 200.
      this.log.error(`Payment event ${event.id} matches no company or plan`);
      return;
    }
    const organizationId = metadata!.organizationId;
    const { method, label } = describeMethod(payment.attributes.source ?? {});
    try {
      await this.db.batch([
        // Fails for an event that was handled before, and takes the rest of the batch with it.
        this.db.sql('insert into payment_events (id) values (?)', event.id),
        this.db.sql(
          `insert into invoices (id, organization_id, organization_name, plan, amount, method, method_label, status)
          values (?, ?, ?, ?, ?, ?, ?, 'paid')`,
          payment.id,
          organizationId,
          org.name,
          plan.data,
          payment.attributes.amount,
          method,
          label,
        ),
        // Paying early for the same plan adds to the time that is left.
        this.db.sql(
          `update organizations set
            ends_at = ?3 + (case when status = 'active' and plan = ?2 then max(ends_at, ?4) else ?4 end),
            status = 'active', plan = ?2
          where id = ?1`,
          organizationId,
          plan.data,
          PAID_DAYS * DAY,
          now(),
        ),
      ]);
    } catch (error) {
      if (/payment_events\.id|invoices\.id/.test(String(error))) return;
      throw error;
    }
    this.outbox.refresh(organizationId);
  }
}

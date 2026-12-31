import { Inject, Injectable } from '@nestjs/common';
import { Db, newId, now } from './db';
import { ENV } from './env';
import type { Env } from './env';
import { Outbox } from './notifications/outbox';
import { DAY, GRACE_DAYS } from './orgs/defaults';
import { OrgsService } from './orgs/orgs.service';

/** How far each timer is: 0 nothing to say, 1 close to its deadline, 2 past it. */
const level = (due: string, done: string) => `case
  when t.${done} is not null or t.${due} is null then 0
  when ?1 >= t.${due} then 2
  when (?1 - t.created_at) * 100 >= coalesce(o.sla_policy ->> '$.warnAtPercent', 75) * (t.${due} - t.created_at) then 1
  else 0 end`;

type Due = {
  id: string;
  organizationId: string;
  number: number;
  subject: string;
  assigneeId: string | null;
  teamMembers: string | null;
  first: number;
  resolution: number;
  isNewlyMissed: number;
};

/** Everything that happens because time passed. The cron in wrangler.jsonc runs it every 5 minutes. */
@Injectable()
export class JobsService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
    private readonly orgs: OrgsService,
    private readonly outbox: Outbox,
  ) {}

  async run() {
    // One failing must not stop the others.
    const results = await Promise.allSettled([
      this.deadlines(),
      this.closeResolved(),
      this.subscriptions(),
      this.deleteCancelled(),
    ]);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length)
      throw new AggregateError(
        failed.map((r) => r.reason as unknown),
        failed.map((r) => String(r.reason)).join('; '),
      );
  }

  // shortcut: 200 tickets each run, raise it when a backlog of warnings builds up
  async deadlines() {
    const due = await this.db.all<Due>(
      `select *, (first = 2 and noticed_first < 2) or (resolution = 2 and noticed_resolution < 2) as isNewlyMissed
      from (
        select t.id, t.organization_id as organizationId, t.number, t.subject, t.assignee_id as assigneeId,
          (select member_ids from teams where id = t.team_id) as teamMembers,
          t.first_response_notice as noticed_first, t.resolution_notice as noticed_resolution,
          ${level('first_response_due_at', 'first_responded_at')} as first,
          ${level('resolution_due_at', 'resolved_at')} as resolution
        from tickets t join organizations o on o.id = t.organization_id
        where t.status in ('new', 'open', 'on_hold') and o.status <> 'suspended'
      ) where first > noticed_first or resolution > noticed_resolution limit 200`,
      now(),
    );
    for (const organizationId of new Set(due.map((t) => t.organizationId))) {
      const tickets = due.filter((t) => t.organizationId === organizationId);
      const org = (await this.orgs.find('id', organizationId))!;
      const staff = await this.db.all<{ id: string; role: string }>(
        `select user_id as id, role from memberships where organization_id = ? and is_active = 1
          and role in ('owner', 'admin', 'agent')`,
        organizationId,
      );
      // Saved first: a crash after this loses a notice, the other order would repeat it every 5 minutes.
      await this.db.batch(
        tickets.map((t) =>
          this.db.sql(
            `update tickets set first_response_notice = max(first_response_notice, ?),
              resolution_notice = max(resolution_notice, ?) where id = ?`,
            t.first,
            t.resolution,
            t.id,
          ),
        ),
      );
      const everyone = staff.map((s) => s.id);
      const admins = staff.filter((s) => s.role !== 'agent').map((s) => s.id);
      await this.outbox.notify(
        org,
        null,
        tickets.map((t) => {
          const team = (JSON.parse(t.teamMembers ?? '[]') as string[]).filter(
            (m) => everyone.includes(m),
          );
          const watchers =
            t.assigneeId && everyone.includes(t.assigneeId)
              ? [t.assigneeId]
              : team.length
                ? team
                : everyone;
          return {
            event: 'sla_warning',
            to: [
              ...watchers,
              ...(t.isNewlyMissed && org.sla.escalateToAdmins ? admins : []),
            ],
            text: `${t.isNewlyMissed ? 'Deadline missed' : 'Close to its deadline'}: ${t.subject}`,
            number: t.number,
          };
        }),
      );
      this.outbox.refresh(organizationId);
    }
  }

  async closeResolved() {
    const ended = `from tickets where status = 'resolved' and resolved_at <= ?1 - ${DAY} * (
      select coalesce(automation ->> '$.autoCloseDays', 3) from organizations where id = tickets.organization_id)`;
    await this.db.batch([
      this.db.sql(
        `insert into ticket_events (id, organization_id, ticket_id, actor, text, created_at)
        select lower(hex(randomblob(16))), organization_id, id, 'Automation', 'changed the status to Closed', ?1 ${ended}`,
        now(),
      ),
      this.db.sql(
        `update tickets set status = 'closed', updated_at = ?1 where id in (select id ${ended})`,
        now(),
      ),
    ]);
  }

  /** Paid time that ends gets a few days of grace; a trial that ends is suspended. */
  async subscriptions() {
    const suspended = await this.db.all<{ id: string }>(
      `update organizations set status = 'suspended'
      where status in ('trialing', 'past_due') and ends_at <= ? returning id`,
      now(),
    );
    const late = await this.db.all<{ id: string }>(
      `update organizations set status = 'past_due', ends_at = ?1 + ?2
      where status = 'active' and ends_at <= ?1 returning id`,
      now(),
      GRACE_DAYS * DAY,
    );
    for (const { id } of suspended)
      await this.tellOwner(
        id,
        (name) =>
          `${name} is suspended because its plan ended. Your team can read tickets but not change them until you pay.`,
      );
    for (const { id } of late)
      await this.tellOwner(
        id,
        (name) =>
          `The paid time of ${name} ended. Pay within ${GRACE_DAYS} days to keep working.`,
      );
  }

  /** The Billing page gave the owner this date when they cancelled. */
  async deleteCancelled() {
    const ended = await this.db.all<{
      id: string;
      name: string;
      email: string | null;
    }>(
      `select o.id, o.name, u.email from organizations o
      left join memberships m on m.organization_id = o.id and m.role = 'owner'
      left join "user" u on u.id = m.user_id
      where o.status = 'cancelled' and o.ends_at <= ? limit 5`,
      now(),
    );
    for (const { email, ...org } of ended) {
      await this.orgs.remove(org, 'Automation');
      if (email)
        this.outbox.mail(
          email,
          `${org.name} was deleted from SISTEAM`,
          `You cancelled the plan of ${org.name}, and the time to come back is over. Its tickets, contacts, articles and files are deleted.`,
        );
    }
  }

  /** Not a notification a person can turn off: it is about the owner's own subscription. */
  private async tellOwner(
    organizationId: string,
    write: (name: string) => string,
  ) {
    const owner = await this.db.first<{
      id: string;
      email: string;
      name: string;
      slug: string;
    }>(
      `select u.id, u.email, o.name, o.slug from memberships m join "user" u on u.id = m.user_id
      join organizations o on o.id = m.organization_id where m.organization_id = ? and m.role = 'owner'`,
      organizationId,
    );
    if (!owner) return;
    const text = write(owner.name);
    await this.db
      .sql(
        'insert into notifications (id, organization_id, user_id, text, created_at) values (?, ?, ?, ?, ?)',
        newId(),
        organizationId,
        owner.id,
        text,
        now(),
      )
      .run();
    this.outbox.mail(
      owner.email,
      `Your SISTEAM plan for ${owner.name}`,
      `${text}\n\n${this.env.WEB_ORIGIN}/app/${owner.slug}/settings/billing`,
    );
    this.outbox.refresh(organizationId);
  }
}

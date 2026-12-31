import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  businessMinutesBetween,
  instant,
  localDate,
  nextDate,
} from '../business-time';
import { Db, now } from '../db';
import { fail } from '../errors';
import { Access, InOrg, Needs } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { DAY } from '../orgs/defaults';
import { OrgsService } from '../orgs/orgs.service';
import { overdueSql } from '../tickets/rules';
import { TicketsService } from '../tickets/tickets.service';

const MAX_DAYS = 400;
const range = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

/** Every date from the first to the last, both included. */
export function datesBetween(from: string, to: string) {
  const dates: string[] = [];
  for (let d = from; d <= to && dates.length <= MAX_DAYS; d = nextDate(d))
    dates.push(d);
  return dates;
}
export function median(values: number[]) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return Math.round(
    sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
  );
}
const average = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

type Row = {
  createdAt: number;
  resolvedAt: number | null;
  firstRespondedAt: number | null;
  resolutionDueAt: number | null;
  pausedMinutes: number;
  categoryId: string | null;
  assigneeId: string | null;
  score: number | null;
};

@Access('staff')
@Controller('orgs/:org/reports')
export class ReportsController {
  constructor(
    private readonly db: Db,
    private readonly orgs: OrgsService,
    private readonly tickets: TicketsService,
  ) {}

  @Get('dashboard')
  async dashboard(@InOrg() ctx: Ctx) {
    const { org } = ctx;
    const today = localDate(org.timezone, now());
    const dates = datesBetween(
      localDate(org.timezone, instant(org.timezone, today, '12:00') - 13 * DAY),
      today,
    );
    const [counts, perDay, mine] = await Promise.all([
      this.db.first<Record<string, number>>(
        `select count(*) as open, coalesce(sum(assignee_id is null), 0) as unassigned,
          coalesce(sum(overdue), 0) as overdue,
          coalesce(sum(not overdue and nearly), 0) as atRisk,
          coalesce(sum(not overdue and not nearly and resolution_due_at is not null), 0) as onTrack
        from (
          select t.assignee_id, t.resolution_due_at, coalesce(${overdueSql}, 0) as overdue,
            coalesce(t.status <> 'pending'
              and (? - t.created_at) * 100 >= ? * (t.resolution_due_at - t.created_at), 0) as nearly
          from tickets t where t.organization_id = ? and t.status not in ('resolved', 'closed'))`,
        now(),
        now(),
        now(),
        org.sla.warnAtPercent,
        org.id,
      ),
      this.db.all<{ date: string; count: number }>(
        `select value ->> 'date' as date, (select count(*) from tickets
            where organization_id = ? and merged_into_id is null
              and created_at >= value ->> 'from' and created_at < value ->> 'to') as count
        from json_each(?) order by key`,
        org.id,
        JSON.stringify(
          dates.map((date) => ({
            date,
            from: instant(org.timezone, date),
            to: instant(org.timezone, nextDate(date)),
          })),
        ),
      ),
      this.tickets.mine(ctx),
    ]);
    const { open, overdue, unassigned, onTrack, atRisk } = counts!;
    return {
      open,
      overdue,
      unassigned,
      perDay,
      sla: { onTrack, atRisk, breached: overdue },
      mine,
    };
  }

  // shortcut: reads every ticket of the range into memory, precompute daily totals past about 20,000 tickets a report
  @Needs('reports')
  @Get('summary')
  async summary(
    @InOrg() { org }: Ctx,
    @Query({ schema: range }) query: z.infer<typeof range>,
  ) {
    const zone = org.timezone;
    const to = query.to ?? localDate(zone, now());
    const from =
      query.from ?? localDate(zone, instant(zone, to, '12:00') - 29 * DAY);
    const dates = datesBetween(from, to);
    if (!dates.length || dates.length > MAX_DAYS)
      fail(400, 'invalid_input', `Choose a range of 1 to ${MAX_DAYS} days.`);
    const start = instant(zone, from);
    const end = instant(zone, nextDate(to));

    const [rows, categories, staff, schedule] = await Promise.all([
      this.db.all<Row>(
        `select created_at as createdAt, resolved_at as resolvedAt, first_responded_at as firstRespondedAt,
          resolution_due_at as resolutionDueAt, sla_paused_minutes as pausedMinutes, category_id as categoryId,
          assignee_id as assigneeId, rating_score as score
        from tickets where organization_id = ?1 and merged_into_id is null
          and ((created_at >= ?2 and created_at < ?3) or (resolved_at >= ?2 and resolved_at < ?3))`,
        org.id,
        start,
        end,
      ),
      this.db.all<{ id: string | null; name: string }>(
        'select id, name from categories where organization_id = ?',
        org.id,
      ),
      this.db.all<{ id: string; name: string }>(
        `select u.id, u.name from memberships m join "user" u on u.id = m.user_id
        where m.organization_id = ? and m.role in ('owner', 'admin', 'agent') order by u.name`,
        org.id,
      ),
      this.orgs.schedule(org),
    ]);

    const within = (at: number | null) =>
      at !== null && at >= start && at < end;
    const created = rows.filter((t) => within(t.createdAt));
    const resolved = rows.filter((t) => within(t.resolvedAt));
    const minutes = (t: Row, until: number) =>
      businessMinutesBetween(schedule, t.createdAt, until);
    const firstResponse = (list: Row[]) =>
      median(
        list.flatMap((t) =>
          t.firstRespondedAt === null ? [] : [minutes(t, t.firstRespondedAt)],
        ),
      );
    const scores = (list: Row[]) =>
      list.flatMap((t) => (t.score === null ? [] : [t.score]));
    const measured = resolved.filter((t) => t.resolutionDueAt !== null);
    const met = measured.filter((t) => t.resolvedAt! <= t.resolutionDueAt!);

    const perDay = new Map(
      dates.map((date) => [date, { date, created: 0, resolved: 0 }]),
    );
    for (const t of created)
      perDay.get(localDate(zone, t.createdAt))!.created++;
    for (const t of resolved)
      perDay.get(localDate(zone, t.resolvedAt!))!.resolved++;

    return {
      created: created.length,
      resolved: resolved.length,
      firstResponseMinutes: firstResponse(created),
      resolutionMinutes: median(
        // Time spent waiting for the requester does not count.
        resolved.map((t) =>
          Math.max(0, minutes(t, t.resolvedAt!) - t.pausedMinutes),
        ),
      ),
      slaCompliance: measured.length
        ? Math.round((100 * met.length) / measured.length)
        : null,
      csat: {
        average: average(scores(resolved)),
        responses: scores(resolved).length,
      },
      perDay: [...perDay.values()],
      byCategory: [...categories, { id: null, name: 'No category' }]
        .map((c) => ({
          name: c.name,
          count: created.filter((t) => t.categoryId === c.id).length,
        }))
        .filter((c) => c.count > 0)
        .sort((a, b) => b.count - a.count),
      agents: staff.map((s) => {
        const own = resolved.filter((t) => t.assigneeId === s.id);
        return {
          ...s,
          resolved: own.length,
          firstResponseMinutes: firstResponse(own),
          csat: average(scores(own)),
        };
      }),
    };
  }
}

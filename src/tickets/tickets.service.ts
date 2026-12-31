import { Injectable } from '@nestjs/common';
import { addBusinessMinutes, businessMinutesBetween } from '../business-time';
import type { Schedule } from '../business-time';
import { Db, newId, now } from '../db';
import { fail, forbidden, notFound } from '../errors';
import { Outbox } from '../notifications/outbox';
import type { Notice, WebhookEvent } from '../notifications/outbox';
import type { Ctx } from '../orgs/access';
import { contactStatement } from '../orgs/contacts';
import type { ContactRef } from '../orgs/contacts';
import { isStaff, priorities } from '../orgs/defaults';
import type { Priority } from '../orgs/defaults';
import { OrgsService } from '../orgs/orgs.service';
import type { Org } from '../orgs/orgs.service';
import {
  applyRules,
  canMoveTo,
  dueDates,
  overdueSql,
  statusLabel,
} from './rules';
import type { Draft, Rule, TicketStatus } from './rules';
import type {
  Changes,
  Filters,
  NewMessage,
  NewTicket,
} from './tickets.schemas';

type Row = {
  id: string;
  number: number;
  subject: string;
  status: TicketStatus;
  priority: Priority;
  channel: 'portal' | 'email' | 'agent';
  contactId: string;
  requesterUserId: string | null;
  requesterName: string;
  requesterEmail: string;
  assigneeId: string | null;
  assigneeName: string | null;
  assigneeEmail: string | null;
  teamId: string | null;
  categoryId: string | null;
  tags: string[];
  customFields: Record<string, string>;
  firstResponseDueAt: number | null;
  resolutionDueAt: number | null;
  firstRespondedAt: number | null;
  resolvedAt: number | null;
  pausedAt: number | null;
  pausedMinutes: number;
  firstResponseNotice: number;
  resolutionNotice: number;
  mergedIntoId: string | null;
  ratingScore: number | null;
  ratingComment: string | null;
  createdAt: number;
  updatedAt: number;
};

const SELECT = `select t.id, t.number, t.subject, t.status, t.priority, t.channel,
    c.id as contactId, c.user_id as requesterUserId, coalesce(nullif(c.name, ''), c.email) as requesterName,
    c.email as requesterEmail, t.assignee_id as assigneeId, a.name as assigneeName, a.email as assigneeEmail,
    t.team_id as teamId, t.category_id as categoryId, t.tags, t.custom_fields as customFields,
    t.first_response_due_at as firstResponseDueAt, t.resolution_due_at as resolutionDueAt,
    t.first_responded_at as firstRespondedAt, t.resolved_at as resolvedAt, t.sla_paused_at as pausedAt,
    t.sla_paused_minutes as pausedMinutes, t.first_response_notice as firstResponseNotice,
    t.resolution_notice as resolutionNotice, t.merged_into_id as mergedIntoId, t.rating_score as ratingScore,
    t.rating_comment as ratingComment, t.created_at as createdAt, t.updated_at as updatedAt
  from tickets t
  join contacts c on c.organization_id = t.organization_id and c.id = t.requester_id
  left join "user" a on a.id = t.assignee_id`;

/** The columns an edit may change. */
const COLUMNS = {
  status: 'status',
  priority: 'priority',
  assigneeId: 'assignee_id',
  teamId: 'team_id',
  categoryId: 'category_id',
  tags: 'tags',
  customFields: 'custom_fields',
  firstResponseDueAt: 'first_response_due_at',
  resolutionDueAt: 'resolution_due_at',
  firstRespondedAt: 'first_responded_at',
  resolvedAt: 'resolved_at',
  pausedAt: 'sla_paused_at',
  pausedMinutes: 'sla_paused_minutes',
  firstResponseNotice: 'first_response_notice',
  resolutionNotice: 'resolution_notice',
  mergedIntoId: 'merged_into_id',
  ratingScore: 'rating_score',
  ratingComment: 'rating_comment',
  updatedAt: 'updated_at',
} as const satisfies Partial<Record<keyof Row, string>>;

const fromDb = (row: Row): Row => ({
  ...row,
  tags: JSON.parse(row.tags as unknown as string) as string[],
  customFields: JSON.parse(row.customFields as unknown as string) as Record<
    string,
    string
  >,
});

/** `requester.id` is the account's id when there is one: pages compare it with the signed-in person. */
const toTicket = (t: Row, staff = true) => ({
  id: t.id,
  number: t.number,
  subject: t.subject,
  status: t.status,
  priority: t.priority,
  channel: t.channel,
  requester: {
    id: t.requesterUserId ?? t.contactId,
    name: t.requesterName,
    email: t.requesterEmail,
  },
  assignee: t.assigneeId
    ? { id: t.assigneeId, name: t.assigneeName, email: t.assigneeEmail }
    : null,
  teamId: t.teamId,
  categoryId: t.categoryId,
  // Tags are the team's own notes.
  tags: staff ? t.tags : [],
  customFields: t.customFields,
  firstResponseDueAt: t.firstResponseDueAt,
  resolutionDueAt: t.resolutionDueAt,
  firstRespondedAt: t.firstRespondedAt,
  resolvedAt: t.resolvedAt,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

const requesterOf = (t: Row) => ({
  name: t.requesterName,
  email: t.requesterEmail,
  userId: t.requesterUserId,
});

export const attachmentUrl = (slug: string, id: string) =>
  `/api/v1/orgs/${slug}/attachments/${id}`;

/** Given when a ticket or reply arrives as an email. */
export type ByEmail = { messageId: string | null };

/** Someone who opened the ticket this recently counts as looking at it. */
const VIEWING = 5 * 60;

/** A ticket being changed: `t` is edited in memory, and only what differs from `before` is saved. */
class Edit {
  readonly t: Row;
  readonly events: string[] = [];
  readonly notices: Notice[] = [];
  constructor(readonly before: Row) {
    this.t = { ...before, updatedAt: now() };
  }

  setStatus(status: TicketStatus, schedule: Schedule) {
    const { t } = this;
    if (t.status === status) return;
    if (t.status === 'pending' && t.pausedAt !== null) {
      // The clock stood still, so both deadlines move by the business time spent waiting.
      const waited = businessMinutesBetween(schedule, t.pausedAt, now());
      const later = (due: number | null) =>
        due === null ? null : addBusinessMinutes(schedule, due, waited);
      if (t.firstRespondedAt === null)
        t.firstResponseDueAt = later(t.firstResponseDueAt);
      t.resolutionDueAt = later(t.resolutionDueAt);
      t.pausedMinutes += waited;
    }
    t.pausedAt = status === 'pending' ? now() : null;
    if (status === 'resolved') t.resolvedAt = now();
    if (status === 'open') t.resolvedAt = null;
    t.status = status;
    this.events.push(`changed the status to ${statusLabel[status]}`);
    if (status === 'resolved' && t.requesterUserId)
      this.notices.push({
        event: 'resolved',
        to: [t.requesterUserId],
        text: `Resolved: ${t.subject}`,
        number: t.number,
      });
  }

  get resolved() {
    return this.t.status === 'resolved' && this.before.status !== 'resolved';
  }
}

@Injectable()
export class TicketsService {
  constructor(
    private readonly db: Db,
    private readonly orgs: OrgsService,
    private readonly outbox: Outbox,
  ) {}

  // ---------------------------------------------------------------- reading

  /** Requesters only ever find their own tickets. An email sender without an account goes by their contact's id. */
  private async load(ctx: Ctx, numbers: number[]) {
    const rows = await this.db.all<Row>(
      `${SELECT} where t.organization_id = ? and t.number in (select value from json_each(?))
      ${isStaff(ctx.role) ? '' : 'and (c.user_id = ? or c.id = ?)'}`,
      ctx.org.id,
      JSON.stringify(numbers),
      ...(isStaff(ctx.role) ? [] : [ctx.user.id, ctx.user.id]),
    );
    return rows.map(fromDb);
  }
  private async one(ctx: Ctx, number: number) {
    const [found] = await this.load(ctx, [number]);
    return found ?? notFound('ticket');
  }

  async list(ctx: Ctx, f: Filters) {
    const staff = isStaff(ctx.role);
    const where = ['t.organization_id = ?', 't.merged_into_id is null'];
    const values: unknown[] = [ctx.org.id];
    const add = (condition: string, ...bound: unknown[]) => {
      where.push(condition);
      values.push(...bound);
    };
    if (!staff) add('c.user_id = ?', ctx.user.id);
    // instr, because D1 refuses a LIKE pattern over 50 bytes.
    if (f.q)
      add(
        `instr(lower('#' || t.number || ' ' || t.subject || ' ' || coalesce(c.name, '') || ' ' || c.email), lower(?)) > 0`,
        f.q,
      );
    if (f.status === 'unresolved')
      add(`t.status not in ('resolved', 'closed')`);
    else if (f.status) add('t.status = ?', f.status);
    if (f.priority) add('t.priority = ?', f.priority);
    if (f.assignee === 'none') add('t.assignee_id is null');
    else if (f.assignee)
      add('t.assignee_id = ?', f.assignee === 'me' ? ctx.user.id : f.assignee);
    if (f.teamId) add('t.team_id = ?', f.teamId);
    if (f.categoryId) add('t.category_id = ?', f.categoryId);
    if (f.requesterId)
      add('(c.id = ? or c.user_id = ?)', f.requesterId, f.requesterId);
    if (f.tag && staff)
      add('exists (select 1 from json_each(t.tags) where value = ?)', f.tag);
    if (f.overdue) add(overdueSql, now(), now());

    const page = await this.db.page<Row>(
      `${SELECT} where ${where.join(' and ')}`,
      values,
      f.cursor,
      't.updated_at',
      't.id',
      (t) => t.updatedAt,
    );
    return {
      ...page,
      items: page.items.map((t) => toTicket(fromDb(t), staff)),
    };
  }

  /** What this agent should work on first, for the dashboard. */
  async mine({ org, user }: Ctx) {
    const rows = await this.db.all<Row>(
      `${SELECT} where t.organization_id = ? and t.assignee_id = ? and t.status not in ('resolved', 'closed')
      order by t.resolution_due_at is null, t.resolution_due_at, t.created_at limit 8`,
      org.id,
      user.id,
    );
    return rows.map((t) => toTicket(fromDb(t)));
  }

  async get(ctx: Ctx, number: number) {
    const t = await this.one(ctx, number);
    const staff = isStaff(ctx.role);
    const key = [ctx.org.id, t.id];
    const [messages, events, linked, into, viewers] = await Promise.all([
      this.messages(ctx, t.id),
      staff
        ? this.db.all(
            `select id, actor, text, created_at as createdAt from ticket_events
            where organization_id = ? and ticket_id = ? order by created_at, rowid`,
            ...key,
          )
        : [],
      this.db.all(
        `select o.number, o.subject, o.status from ticket_links l join tickets o on o.id = l.other_id
        where l.organization_id = ? and l.ticket_id = ? ${staff ? '' : 'and o.requester_id = ?'} order by o.number`,
        ...key,
        ...(staff ? [] : [t.contactId]),
      ),
      t.mergedIntoId
        ? this.db.first<{ number: number }>(
            'select number from tickets where organization_id = ? and id = ?',
            ctx.org.id,
            t.mergedIntoId,
          )
        : null,
      staff ? this.viewers(ctx, t.id) : [],
    ]);
    return {
      ...toTicket(t, staff),
      messages,
      events,
      linked,
      mergedInto: into?.number ?? null,
      rating: t.ratingScore
        ? { score: t.ratingScore, comment: t.ratingComment ?? '' }
        : null,
      viewers,
    };
  }

  private async messages({ org, role }: Ctx, ticketId: string, only?: string) {
    const visible = `m.organization_id = ? and m.ticket_id = ?
      ${isStaff(role) ? '' : 'and m.is_internal = 0'} ${only ? 'and m.id = ?' : ''}`;
    const values = [org.id, ticketId, ...(only ? [only] : [])];
    const [messages, files] = await Promise.all([
      this.db.all<Record<string, string | number | null>>(
        `select m.id, coalesce(u.id, c.user_id, c.id, '') as authorId,
          coalesce(u.name, nullif(c.name, ''), c.email, m.author_name, 'Former member') as authorName,
          coalesce(u.email, c.email, '') as authorEmail, m.author_contact_id as contactId, m.body,
          m.is_internal as isInternal, m.created_at as createdAt
        from ticket_messages m
        left join "user" u on u.id = m.author_user_id
        left join contacts c on c.organization_id = m.organization_id and c.id = m.author_contact_id
        where ${visible} order by m.created_at, m.rowid`,
        ...values,
      ),
      this.db.all<{
        id: string;
        messageId: string;
        fileName: string;
        size: number;
        contentType: string;
      }>(
        `select f.id, f.message_id as messageId, f.file_name as fileName, f.size, f.content_type as contentType
        from attachments f join ticket_messages m on m.id = f.message_id where ${visible} order by f.rowid`,
        ...values,
      ),
    ]);
    return messages.map((m) => ({
      id: m.id,
      author: { id: m.authorId, name: m.authorName, email: m.authorEmail },
      fromRequester: m.contactId !== null,
      body: m.body,
      isInternal: m.isInternal === 1,
      attachments: files
        .filter((f) => f.messageId === m.id)
        .map((f) => ({
          id: f.id,
          fileName: f.fileName,
          size: f.size,
          contentType: f.contentType,
          url: attachmentUrl(org.slug, f.id),
        })),
      createdAt: m.createdAt,
    }));
  }

  /** Also records that this person has the ticket open. */
  private async viewers({ org, user }: Ctx, ticketId: string) {
    const recent = now() - VIEWING;
    const others = await this.db.all<{ id: string; name: string }>(
      `select u.id, u.name from ticket_viewers v join "user" u on u.id = v.user_id
      where v.organization_id = ? and v.ticket_id = ? and v.seen_at > ? order by u.name`,
      org.id,
      ticketId,
      recent,
    );
    if (!user.isKey) {
      await this.db
        .sql(
          `insert into ticket_viewers (organization_id, ticket_id, user_id, seen_at) values (?, ?, ?, ?)
          on conflict (ticket_id, user_id) do update set seen_at = excluded.seen_at`,
          org.id,
          ticketId,
          user.id,
          now(),
        )
        .run();
      // Only on arrival, or two open pages would refresh each other forever.
      if (!others.some((v) => v.id === user.id)) this.outbox.refresh(org.id);
    }
    return others.filter((v) => v.id !== user.id).map((v) => v.name);
  }

  // ---------------------------------------------------------------- changing

  private event(org: Org, ticketId: string, actor: string, text: string) {
    return this.db.sql(
      'insert into ticket_events (id, organization_id, ticket_id, actor, text, created_at) values (?, ?, ?, ?, ?, ?)',
      newId(),
      org.id,
      ticketId,
      actor,
      text,
      now(),
    );
  }

  private statements(org: Org, actor: string, { before, t, events }: Edit) {
    const changed = (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter(
      (key) => t[key] !== before[key],
    );
    const update = changed.length
      ? [
          this.db.sql(
            `update tickets set ${changed.map((key) => `${COLUMNS[key]} = ?`).join(', ')}
            where organization_id = ? and id = ?`,
            ...changed.map((key) =>
              typeof t[key] === 'object' && t[key] !== null
                ? JSON.stringify(t[key])
                : t[key],
            ),
            org.id,
            t.id,
          ),
        ]
      : [];
    return [
      ...update,
      ...events.map((text) => this.event(org, t.id, actor, text)),
    ];
  }

  private async save(
    { org, user }: Ctx,
    edits: Edit[],
    extra: D1PreparedStatement[] = [],
    webhooks: WebhookEvent[] = ['ticket.updated'],
  ) {
    const all = [
      ...extra,
      ...edits.flatMap((e) => this.statements(org, user.name, e)),
    ];
    if (all.length) await this.db.batch(all);
    await this.outbox.notify(
      org,
      user.id,
      edits.flatMap((e) => e.notices),
    );
    for (const e of edits) {
      if (e.resolved)
        await this.outbox.mailRequester(org, e.t, requesterOf(e.t), 'resolved');
      this.outbox.webhook(
        org,
        e.resolved ? [...webhooks, 'ticket.resolved'] : webhooks,
        toTicket(e.t),
      );
    }
  }

  /** Every id a client sends must belong to this company. */
  private async mustExist(
    org: Org,
    table: 'teams' | 'categories',
    id: string | null | undefined,
    name: string,
  ) {
    if (
      id &&
      !(await this.db.first(
        `select 1 from ${table} where organization_id = ? and id = ?`,
        org.id,
        id,
      ))
    )
      notFound(name);
  }
  private staff(org: Org) {
    return this.db.all<{ id: string; name: string; email: string }>(
      `select u.id, u.name, u.email from memberships m join "user" u on u.id = m.user_id
      where m.organization_id = ? and m.is_active = 1 and m.role in ('owner', 'admin', 'agent')`,
      org.id,
    );
  }

  /** Keeps answers to fields that exist. Requesters must answer the required ones. */
  private async answers(
    org: Org,
    given: Record<string, string>,
    mustBeComplete = false,
  ) {
    const fields = await this.db.all<{
      id: string;
      label: string;
      type: string;
      options: string;
      required: number;
    }>(
      'select id, label, type, options, required from custom_fields where organization_id = ?',
      org.id,
    );
    const kept: Record<string, string> = {};
    for (const f of fields) {
      const value = given[f.id]?.trim();
      if (!value) {
        if (
          mustBeComplete &&
          f.required &&
          org.features.includes('custom_fields')
        )
          fail(400, 'invalid_input', `Fill in "${f.label}".`);
        // An empty answer clears the old one.
        if (value === '') kept[f.id] = '';
        continue;
      }
      if (
        f.type === 'select' &&
        !(JSON.parse(f.options) as string[]).includes(value)
      )
        fail(400, 'invalid_input', `Choose an option for "${f.label}".`);
      kept[f.id] = value;
    }
    return kept;
  }

  /** Files are uploaded first and belong to nobody's message until this runs. */
  private claimFiles(
    { org, user }: Ctx,
    messageId: string,
    ids: string[],
    byEmail?: ByEmail,
  ) {
    return this.db.sql(
      `update attachments set message_id = ? where organization_id = ? and message_id is null
        and uploaded_by is ? and id in (select value from json_each(?))`,
      messageId,
      org.id,
      user.isKey || byEmail ? null : user.id,
      JSON.stringify(ids),
    );
  }

  async create(ctx: Ctx, input: NewTicket, byEmail?: ByEmail) {
    const { org, user } = ctx;
    const staff = isStaff(ctx.role);
    if (user.isKey && !input.requesterEmail)
      fail(400, 'invalid_input', 'requesterEmail is required.');
    const [customFields, schedule, old] = await Promise.all([
      this.answers(org, input.customFields ?? {}, !staff && !byEmail),
      this.orgs.schedule(org),
      input.followUpTo === undefined ? null : this.one(ctx, input.followUpTo),
      this.mustExist(org, 'categories', input.categoryId, 'category'),
    ]);

    const [email, name] =
      staff && input.requesterEmail && input.requesterEmail !== user.email
        ? [input.requesterEmail, input.requesterEmail.split('@')[0]]
        : [user.email, user.name];
    const requester = (await contactStatement(
      this.db,
      org.id,
      email,
      name,
    ).first<ContactRef>())!;

    const channel = byEmail ? 'email' : staff ? 'agent' : 'portal';
    const draft = await this.route(org, {
      subject: input.subject,
      requesterEmail: requester.email,
      channel,
      priority: (staff && input.priority) || 'normal',
      categoryId: input.categoryId ?? null,
      teamId: null,
      assigneeId: (staff && input.assigneeId) || null,
      tags: (staff && input.tags) || [],
    });

    const createdAt = now();
    const id = newId();
    const messageId = newId();
    const due = org.features.includes('sla')
      ? dueDates(org.sla, schedule, draft.priority, createdAt)
      : { firstResponseDueAt: null, resolutionDueAt: null };
    const links = old ? this.linkStatements(org, id, old.id) : [];
    await this.db.batch([
      this.db.sql(
        `insert into ticket_counters (organization_id, last_number) values (?, 1001)
        on conflict (organization_id) do update set last_number = last_number + 1`,
        org.id,
      ),
      this.db.sql(
        `insert into tickets (id, organization_id, number, subject, priority, channel, requester_id, assignee_id,
          team_id, category_id, tags, custom_fields, first_response_due_at, resolution_due_at, created_at, updated_at)
        values (?1, ?2, (select last_number from ticket_counters where organization_id = ?2),
          ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)`,
        id,
        org.id,
        input.subject,
        draft.priority,
        channel,
        requester.id,
        draft.assigneeId,
        draft.teamId,
        draft.categoryId,
        JSON.stringify(draft.tags),
        JSON.stringify(customFields),
        due.firstResponseDueAt,
        due.resolutionDueAt,
        createdAt,
      ),
      this.db.sql(
        `insert into ticket_messages (id, organization_id, ticket_id, author_contact_id, body, email_message_id, created_at)
        values (?, ?, ?, ?, ?, ?, ?)`,
        messageId,
        org.id,
        id,
        requester.id,
        input.description,
        byEmail?.messageId ?? null,
        createdAt,
      ),
      this.claimFiles(ctx, messageId, input.attachmentIds, byEmail),
      this.event(org, id, user.name, 'created the ticket'),
      ...(draft.assignee
        ? [
            this.event(
              org,
              id,
              draft.byHand ? user.name : 'Automation',
              `assigned this to ${draft.assignee.name}`,
            ),
          ]
        : []),
      ...links,
    ]);

    const row = fromDb(
      (await this.db.first<Row>(
        `${SELECT} where t.organization_id = ? and t.id = ?`,
        org.id,
        id,
      ))!,
    );
    const about = { number: row.number };
    await this.outbox.notify(org, user.id, [
      {
        ...about,
        event: 'new_ticket',
        to: draft.watchers.filter((w) => w !== draft.assigneeId),
        text: `${row.requesterName} sent a new ticket: ${row.subject}`,
      },
      {
        ...about,
        event: 'assigned',
        to: draft.assigneeId ? [draft.assigneeId] : [],
        text: `${draft.byHand ? user.name : 'Automation'} assigned a ticket to you: ${row.subject}`,
      },
    ]);
    await this.outbox.mailRequester(org, row, requesterOf(row), 'received');
    this.outbox.webhook(org, ['ticket.created'], toTicket(row));
    return toTicket(row, staff);
  }

  /** Decides where a new ticket goes: automation rules first, then automatic assignment. */
  private async route(org: Org, given: Draft) {
    const automated = org.features.includes('automation');
    const [staff, teams, categories, rules] = await Promise.all([
      this.staff(org),
      this.db.all<{ id: string; member_ids: string }>(
        'select id, member_ids from teams where organization_id = ?',
        org.id,
      ),
      this.db.all<{ id: string; team_id: string | null }>(
        'select id, team_id from categories where organization_id = ?',
        org.id,
      ),
      automated
        ? this.db.all<{ conditions: string; actions: string }>(
            'select conditions, actions from automation_rules where organization_id = ? and is_active = 1 order by rowid',
            org.id,
          )
        : [],
    ]);
    if (given.assigneeId && !staff.some((s) => s.id === given.assigneeId))
      notFound('member');

    // A rule can still name something that was deleted, and that must not stop the ticket.
    const parsed = rules.map((r): Rule => ({
      conditions: JSON.parse(r.conditions) as Rule['conditions'],
      actions: (JSON.parse(r.actions) as Rule['actions']).filter(
        ({ type, value }) =>
          type === 'set_category'
            ? categories.some((c) => c.id === value)
            : type === 'set_team'
              ? teams.some((t) => t.id === value)
              : type === 'set_assignee'
                ? staff.some((s) => s.id === value)
                : type === 'set_priority'
                  ? (priorities as readonly string[]).includes(value)
                  : value !== '',
      ),
    }));
    const draft = applyRules(given, parsed);
    draft.teamId ??=
      categories.find((c) => c.id === draft.categoryId)?.team_id ?? null;
    draft.assigneeId = given.assigneeId ?? draft.assigneeId;

    const team = teams.find((t) => t.id === draft.teamId);
    const memberIds = team ? (JSON.parse(team.member_ids) as string[]) : [];
    const inTeam = staff.filter((s) => memberIds.includes(s.id));
    const watchers = (inTeam.length ? inTeam : staff).map((s) => s.id);
    if (!draft.assigneeId && automated && org.automation.assignment !== 'off')
      draft.assigneeId = await this.nextAgent(org, watchers);
    return {
      ...draft,
      watchers,
      byHand: given.assigneeId !== null,
      assignee: staff.find((s) => s.id === draft.assigneeId),
    };
  }

  /** Whoever waited longest for a new ticket, or has the fewest open ones. */
  private async nextAgent(org: Org, ids: string[]) {
    const next = await this.db.first<{ id: string }>(
      `select s.value as id,
        (select max(created_at) from tickets where organization_id = ?1 and assignee_id = s.value) as last,
        (select count(*) from tickets where organization_id = ?1 and assignee_id = s.value
          and status not in ('resolved', 'closed')) as load
      from json_each(?2) s
      order by ${org.automation.assignment === 'load_based' ? 'load,' : ''} last is not null, last, s.key limit 1`,
      org.id,
      JSON.stringify(ids),
    );
    return next?.id ?? null;
  }

  /** `skipBlocked` leaves out tickets that may not move to the chosen status instead of failing. */
  async change(
    ctx: Ctx,
    numbers: number[],
    changes: Changes,
    skipBlocked = false,
  ) {
    const { org, user } = ctx;
    const [found, schedule, staff, customFields] = await Promise.all([
      this.load(ctx, numbers),
      this.orgs.schedule(org),
      changes.assigneeId ? this.staff(org) : [],
      changes.customFields ? this.answers(org, changes.customFields) : null,
      this.mustExist(org, 'teams', changes.teamId, 'team'),
      this.mustExist(org, 'categories', changes.categoryId, 'category'),
    ]);
    if (found.length !== new Set(numbers).size) notFound('ticket');
    const assignee = staff.find((s) => s.id === changes.assigneeId);
    if (changes.assigneeId && !assignee) notFound('member');

    const allowed = found.filter(
      (t) => !changes.status || canMoveTo(t.status, changes.status),
    );
    const [blocked] = found.filter((t) => !allowed.includes(t));
    if (blocked && !skipBlocked)
      fail(
        409,
        'invalid_transition',
        `A ticket cannot go from ${statusLabel[blocked.status]} to ${statusLabel[changes.status!]}.`,
      );

    const edits = allowed.map((before) => {
      const edit = new Edit(before);
      const { t } = edit;
      if (changes.priority && changes.priority !== t.priority) {
        t.priority = changes.priority;
        edit.events.push(`changed the priority to ${t.priority}`);
        if (org.features.includes('sla')) {
          const due = dueDates(
            org.sla,
            schedule,
            t.priority,
            t.createdAt,
            t.pausedMinutes,
          );
          // A timer that already stopped keeps the deadline it was measured against.
          if (t.firstRespondedAt === null) {
            t.firstResponseDueAt = due.firstResponseDueAt;
            t.firstResponseNotice = 0;
          }
          if (t.resolvedAt === null) {
            t.resolutionDueAt = due.resolutionDueAt;
            t.resolutionNotice = 0;
          }
        }
      }
      if (
        changes.assigneeId !== undefined &&
        changes.assigneeId !== t.assigneeId
      ) {
        t.assigneeId = changes.assigneeId;
        t.assigneeName = assignee?.name ?? null;
        t.assigneeEmail = assignee?.email ?? null;
        edit.events.push(
          assignee
            ? `assigned this to ${assignee.name}`
            : 'removed the assignee',
        );
        if (assignee)
          edit.notices.push({
            event: 'assigned',
            to: [assignee.id],
            text: `${user.name} assigned a ticket to you: ${t.subject}`,
            number: t.number,
          });
      }
      if (changes.teamId !== undefined) t.teamId = changes.teamId;
      if (changes.categoryId !== undefined) t.categoryId = changes.categoryId;
      if (changes.tags) t.tags = changes.tags;
      if (customFields) t.customFields = { ...t.customFields, ...customFields };
      if (changes.status) edit.setStatus(changes.status, schedule);
      return edit;
    });
    await this.save(ctx, edits);
    return { updated: edits.length, skipped: found.length - edits.length };
  }

  async reply(ctx: Ctx, number: number, input: NewMessage, byEmail?: ByEmail) {
    const { org, user } = ctx;
    const staff = isStaff(ctx.role);
    if (input.isInternal && !staff) forbidden();
    const before = await this.one(ctx, number);
    if (before.status === 'closed' && !input.isInternal)
      fail(
        409,
        'ticket_closed',
        'This ticket is closed. Create a follow-up ticket instead.',
      );

    const edit = new Edit(before);
    const { t } = edit;
    const id = newId();
    if (input.isInternal) {
      const mentioned = (await this.staff(org)).filter((s) =>
        input.body.includes(`@${s.name}`),
      );
      edit.notices.push({
        event: 'mention',
        to: mentioned.map((s) => s.id),
        text: `${user.name} mentioned you: ${t.subject}`,
        number,
      });
    } else {
      const schedule = await this.orgs.schedule(org);
      if (staff) {
        t.firstRespondedAt ??= now();
        if (t.status === 'new') edit.setStatus('open', schedule);
      } else if (t.status === 'pending' || t.status === 'resolved')
        edit.setStatus('open', schedule);
      const to = staff ? t.requesterUserId : t.assigneeId;
      edit.notices.push({
        event: staff ? 'agent_reply' : 'requester_reply',
        to: to ? [to] : [],
        text: `${user.name} replied: ${t.subject}`,
        number,
      });
    }

    await this.save(
      ctx,
      [edit],
      [
        this.db.sql(
          `insert into ticket_messages (id, organization_id, ticket_id, author_user_id, author_contact_id, author_name,
            body, is_internal, email_message_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          org.id,
          t.id,
          staff && !user.isKey ? user.id : null,
          staff ? null : t.contactId,
          user.isKey ? user.name : null,
          input.body,
          input.isInternal ? 1 : 0,
          byEmail?.messageId ?? null,
          now(),
        ),
        this.claimFiles(ctx, id, input.attachmentIds, byEmail),
      ],
      input.isInternal ? [] : ['ticket.replied'],
    );
    if (staff && !input.isInternal && t.requesterUserId !== user.id)
      await this.outbox.mailRequester(
        org,
        t,
        requesterOf(t),
        'reply',
        input.body,
      );
    const [message] = await this.messages(ctx, t.id, id);
    return message;
  }

  // Both directions are stored, so one lookup finds every linked ticket.
  private linkStatements(org: Org, a: string, b: string) {
    return [
      [a, b],
      [b, a],
    ].map(([from, to]) =>
      this.db.sql(
        'insert or ignore into ticket_links (organization_id, ticket_id, other_id) values (?, ?, ?)',
        org.id,
        from,
        to,
      ),
    );
  }

  async link(ctx: Ctx, number: number, other: number) {
    const t = await this.one(ctx, number);
    const o = await this.one(ctx, other);
    if (t.id === o.id)
      fail(422, 'same_ticket', 'Choose a different ticket to link.');
    const edit = new Edit(t);
    edit.events.push(`linked ticket #${other}`);
    await this.save(ctx, [edit], this.linkStatements(ctx.org, t.id, o.id), []);
  }

  async unlink(ctx: Ctx, number: number, other: number) {
    const t = await this.one(ctx, number);
    const o = await this.one(ctx, other);
    await this.db
      .sql(
        `delete from ticket_links where organization_id = ?1
          and ((ticket_id = ?2 and other_id = ?3) or (ticket_id = ?3 and other_id = ?2))`,
        ctx.org.id,
        t.id,
        o.id,
      )
      .run();
  }

  async merge(ctx: Ctx, number: number, into: number) {
    const from = await this.one(ctx, number);
    const target = await this.one(ctx, into);
    if (from.id === target.id || from.mergedIntoId || target.mergedIntoId)
      fail(422, 'invalid_merge', 'Choose a different ticket to merge into.');
    if (from.contactId !== target.contactId)
      fail(
        422,
        'different_requester',
        'Only tickets from the same requester can be merged.',
      );
    const source = new Edit(from);
    source.t.mergedIntoId = target.id;
    source.t.status = 'closed';
    source.t.pausedAt = null;
    source.events.push(`merged this into ticket #${into}`);
    const kept = new Edit(target);
    kept.events.push(`merged ticket #${number} into this`);
    await this.save(
      ctx,
      [source, kept],
      [
        this.db.sql(
          'update ticket_messages set ticket_id = ? where organization_id = ? and ticket_id = ?',
          target.id,
          ctx.org.id,
          from.id,
        ),
      ],
    );
  }

  /** The requester may stop their own request at any point, so the staff-side steps do not apply. */
  async close(ctx: Ctx, number: number) {
    const before = await this.one(ctx, number);
    if (before.status === 'closed') return;
    const edit = new Edit(before);
    if (before.status !== 'resolved') edit.t.resolvedAt = now();
    edit.setStatus('closed', await this.orgs.schedule(ctx.org));
    await this.save(ctx, [edit]);
  }

  async reopen(ctx: Ctx, number: number) {
    const before = await this.one(ctx, number);
    if (before.status !== 'resolved')
      fail(
        409,
        'invalid_transition',
        'Only a resolved ticket can be reopened.',
      );
    const edit = new Edit(before);
    edit.setStatus('open', await this.orgs.schedule(ctx.org));
    await this.save(ctx, [edit]);
  }

  async rate(
    ctx: Ctx,
    number: number,
    rating: { score: number; comment: string },
  ) {
    const before = await this.one(ctx, number);
    if (before.requesterUserId !== ctx.user.id) forbidden();
    if (before.status !== 'resolved' && before.status !== 'closed')
      fail(409, 'not_resolved', 'You can rate a ticket once it is resolved.');
    const edit = new Edit(before);
    edit.t.ratingScore = rating.score;
    edit.t.ratingComment = rating.comment;
    await this.save(ctx, [edit], [], []);
  }
}

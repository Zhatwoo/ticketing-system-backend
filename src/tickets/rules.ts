import { addBusinessMinutes } from '../business-time';
import type { Schedule } from '../business-time';
import type { Priority, SlaPolicy } from '../orgs/defaults';

export const statuses = [
  'new',
  'open',
  'pending',
  'on_hold',
  'resolved',
  'closed',
] as const;
export type TicketStatus = (typeof statuses)[number];
export const statusLabel: Record<TicketStatus, string> = {
  new: 'New',
  open: 'Open',
  pending: 'Pending',
  on_hold: 'On hold',
  resolved: 'Resolved',
  closed: 'Closed',
};

// The same table as lib/rules.ts in the web app, which only shows what is allowed here.
const nextStatuses: Record<TicketStatus, TicketStatus[]> = {
  new: ['open'],
  open: ['pending', 'on_hold', 'resolved'],
  pending: ['open'],
  on_hold: ['open', 'resolved'],
  resolved: ['open', 'closed'],
  closed: [],
};
export const canMoveTo = (from: TicketStatus, to: TicketStatus) =>
  from === to || nextStatuses[from].includes(to);

export type Timed = {
  status: TicketStatus;
  createdAt: number;
  firstResponseDueAt: number | null;
  resolutionDueAt: number | null;
  firstRespondedAt: number | null;
  resolvedAt: number | null;
};
export const isOverdue = (t: Timed, now: number) =>
  !['pending', 'resolved', 'closed'].includes(t.status) &&
  ((t.firstRespondedAt === null &&
    t.firstResponseDueAt !== null &&
    now >= t.firstResponseDueAt) ||
    (t.resolvedAt === null &&
      t.resolutionDueAt !== null &&
      now >= t.resolutionDueAt));
/** The same condition for a query on `tickets t`. Bind the current time twice. */
export const overdueSql = `(t.status not in ('pending', 'resolved', 'closed') and (
  (t.first_responded_at is null and t.first_response_due_at <= ?)
  or (t.resolved_at is null and t.resolution_due_at <= ?)))`;

export function dueDates(
  policy: SlaPolicy,
  schedule: Schedule,
  priority: Priority,
  createdAt: number,
  pausedMinutes = 0,
) {
  const { firstResponse, resolution } = policy.targets[priority];
  const due = (minutes: number) =>
    addBusinessMinutes(schedule, createdAt, minutes + pausedMinutes);
  return {
    firstResponseDueAt: due(firstResponse),
    resolutionDueAt: due(resolution),
  };
}

export type Rule = {
  conditions: {
    field: 'category' | 'priority' | 'channel' | 'subject' | 'requester_email';
    operator: 'is' | 'contains';
    value: string;
  }[];
  actions: {
    type:
      'set_category' | 'set_priority' | 'set_team' | 'set_assignee' | 'add_tag';
    value: string;
  }[];
};
export type Draft = {
  subject: string;
  requesterEmail: string;
  channel: string;
  priority: Priority;
  categoryId: string | null;
  teamId: string | null;
  assigneeId: string | null;
  tags: string[];
};

/** Rules run in order, so a later one sees what an earlier one changed. */
export function applyRules(draft: Draft, rules: Rule[]): Draft {
  return rules.reduce((d, rule) => {
    const values = {
      category: d.categoryId ?? '',
      priority: d.priority,
      channel: d.channel,
      subject: d.subject,
      requester_email: d.requesterEmail,
    };
    const matches = rule.conditions.every(({ field, operator, value }) => {
      const actual = values[field].toLowerCase();
      const wanted = value.trim().toLowerCase();
      return operator === 'is' ? actual === wanted : actual.includes(wanted);
    });
    if (!matches) return d;
    const next = { ...d, tags: [...d.tags] };
    for (const { type, value } of rule.actions) {
      if (type === 'set_category') next.categoryId = value;
      if (type === 'set_priority') next.priority = value as Priority;
      if (type === 'set_team') next.teamId = value;
      if (type === 'set_assignee') next.assigneeId = value;
      if (type === 'add_tag' && !next.tags.includes(value))
        next.tags.push(value);
    }
    return next;
  }, draft);
}

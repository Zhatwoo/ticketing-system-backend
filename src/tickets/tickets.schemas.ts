import { z } from 'zod';
import { priorities } from '../orgs/defaults';
import { email, id, line } from '../validation';
import { statuses } from './rules';

const ticketNumber = z.number().int().positive();
const text = z.string().trim().min(1).max(50_000);
const tags = z
  .array(line(50))
  .max(20)
  .transform((names) => [...new Set(names)]);
const answers = z.record(id, z.string().max(2000));
const attachmentIds = z.array(id).max(20);

export const filters = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum([...statuses, 'unresolved']).optional(),
  priority: z.enum(priorities).optional(),
  /** A member id, "me" or "none". */
  assignee: id.optional(),
  teamId: id.optional(),
  categoryId: id.optional(),
  tag: z.string().max(50).optional(),
  requesterId: id.optional(),
  overdue: z.literal('1').optional(),
  cursor: z.string().max(100).optional(),
});
export type Filters = z.infer<typeof filters>;

export const newTicket = z.object({
  subject: line(200),
  description: text,
  requesterEmail: email.optional(),
  categoryId: id.nullish(),
  priority: z.enum(priorities).optional(),
  assigneeId: id.nullish(),
  tags: tags.optional(),
  customFields: answers.optional(),
  attachmentIds,
  followUpTo: ticketNumber.optional(),
});
export type NewTicket = z.infer<typeof newTicket>;

export const changes = z.object({
  status: z.enum(statuses).optional(),
  priority: z.enum(priorities).optional(),
  assigneeId: id.nullable().optional(),
  teamId: id.nullable().optional(),
  categoryId: id.nullable().optional(),
  tags: tags.optional(),
  customFields: answers.optional(),
});
export type Changes = z.infer<typeof changes>;

export const bulk = z.object({
  numbers: z.array(ticketNumber).min(1).max(100),
  changes,
});
export const newMessage = z.object({
  body: text,
  isInternal: z.boolean(),
  attachmentIds,
});
export type NewMessage = z.infer<typeof newMessage>;

export const linkInput = z.object({ number: ticketNumber });
export const mergeInput = z.object({ into: ticketNumber });
export const ratingInput = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().trim().max(2000),
});

import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { TakesApiKeys } from '../auth/auth.guard';
import { Db, newId, now } from '../db';
import { fail, forbidden, notFound } from '../errors';
import { InOrg, needs } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { isAdmin, isStaff, priorities } from '../orgs/defaults';
import type { Feature } from '../orgs/defaults';
import type { Org } from '../orgs/orgs.service';
import { webhookEvents } from '../notifications/outbox';
import { statuses } from '../tickets/rules';
import { filters } from '../tickets/tickets.schemas';
import { email, id, line } from '../validation';

type List = {
  table: string;
  /** What a client may send. Creating needs every field, changing any of them. */
  fields: z.ZodObject;
  json?: string[];
  bool?: string[];
  /** Sent to the client, but only changed by the server. */
  readOnly?: string[];
  /** Fields holding ids, which must belong to the same company. */
  refs?: Record<string, string>;
  /** The portal's ticket form needs these. */
  requestersRead?: true;
  staffWrite?: true;
  feature?: Feature;
};

const name = line(100);
const text = (max: number) => z.string().trim().max(max);

/** Thirteen simple lists that differ only in their columns and in who may change them. */
const lists: Record<string, List> = {
  views: {
    table: 'views',
    fields: z.object({ name, filters: filters.omit({ cursor: true }) }),
    json: ['filters'],
    staffWrite: true,
  },
  contacts: {
    table: 'contacts',
    fields: z.object({
      name,
      email,
      phone: text(40),
      companyId: id.nullable(),
    }),
    readOnly: ['createdAt'],
    refs: { companyId: 'client_companies' },
    staffWrite: true,
  },
  'client-companies': {
    table: 'client_companies',
    fields: z.object({ name, domain: text(253) }),
    staffWrite: true,
  },
  teams: {
    table: 'teams',
    fields: z.object({
      name,
      description: text(500),
      memberIds: z.array(id).max(500),
    }),
    json: ['memberIds'],
    refs: { memberIds: 'memberships' },
  },
  categories: {
    table: 'categories',
    fields: z.object({ name, teamId: id.nullable() }),
    refs: { teamId: 'teams' },
    requestersRead: true,
  },
  tags: {
    table: 'tags',
    fields: z.object({ name: line(50) }),
    staffWrite: true,
  },
  'custom-fields': {
    table: 'custom_fields',
    fields: z.object({
      label: name,
      type: z.enum(['text', 'number', 'date', 'select']),
      options: z.array(line(100)).max(100),
      required: z.boolean(),
    }),
    json: ['options'],
    bool: ['required'],
    requestersRead: true,
    feature: 'custom_fields',
  },
  'canned-replies': {
    table: 'canned_replies',
    fields: z.object({
      name,
      body: text(20_000),
      setStatus: z.enum(statuses).nullable(),
      setPriority: z.enum(priorities).nullable(),
    }),
  },
  holidays: {
    table: 'holidays',
    fields: z.object({ name, date: z.iso.date() }),
  },
  'automation-rules': {
    table: 'automation_rules',
    fields: z.object({
      name,
      isActive: z.boolean(),
      conditions: z
        .array(
          z.object({
            field: z.enum([
              'category',
              'priority',
              'channel',
              'subject',
              'requester_email',
            ]),
            operator: z.enum(['is', 'contains']),
            value: line(200),
          }),
        )
        .max(20),
      actions: z
        .array(
          z.object({
            type: z.enum([
              'set_category',
              'set_priority',
              'set_team',
              'set_assignee',
              'add_tag',
            ]),
            value: line(100),
          }),
        )
        .min(1)
        .max(20),
    }),
    json: ['conditions', 'actions'],
    bool: ['isActive'],
    feature: 'automation',
  },
  webhooks: {
    table: 'webhooks',
    fields: z.object({
      url: z.url({ protocol: /^https$/ }).max(2000),
      events: z.array(z.enum(webhookEvents)).min(1),
      isActive: z.boolean(),
    }),
    json: ['events'],
    bool: ['isActive'],
    feature: 'webhooks',
  },
  articles: {
    table: 'articles',
    fields: z.object({
      slug: z
        .string()
        .max(100)
        .regex(/^[a-z0-9-]*$/),
      title: line(200),
      body: text(200_000),
      categoryId: id.nullable(),
      status: z.enum(['draft', 'published']),
      visibility: z.enum(['public', 'internal']),
    }),
    readOnly: ['helpful', 'notHelpful', 'updatedAt'],
    refs: { categoryId: 'article_categories' },
    staffWrite: true,
  },
  'article-categories': {
    table: 'article_categories',
    fields: z.object({ name }),
    staffWrite: true,
  },
};

type Item = Record<string, unknown> & { id: string };
const columnOf = (field: string) =>
  field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const toColumn = (list: List, field: string, value: unknown) =>
  list.json?.includes(field)
    ? JSON.stringify(value)
    : typeof value === 'boolean'
      ? Number(value)
      : value;

// Registered last in app.module.ts: its paths would also match the other company routes.
@TakesApiKeys()
@Controller('orgs/:org/:list')
export class ListsController {
  constructor(private readonly db: Db) {}

  @Get()
  async all(@InOrg() { org, role }: Ctx, @Param('list') listName: string) {
    const list = this.find(listName);
    if (!isStaff(role) && !list.requestersRead) forbidden();
    return this.rows(list, org);
  }

  @Post()
  async create(
    @InOrg() ctx: Ctx,
    @Param('list') listName: string,
    @Body() body: unknown,
  ) {
    const list = this.writable(ctx, listName);
    const input = parse(list.fields, body);
    const itemId = newId();
    const values = await this.prepare(ctx.org, list, input, itemId);
    if (list.table === 'contacts') values.created_at = now();
    const columns = Object.keys(values);
    await this.write(ctx, listName, 'Added', input, [
      this.db.sql(
        `insert into ${list.table} (id, organization_id, ${columns.join(', ')})
        values (?, ?, ${columns.map(() => '?').join(', ')})`,
        itemId,
        ctx.org.id,
        ...Object.values(values),
      ),
    ]);
    return this.one(list, ctx.org, itemId);
  }

  @Patch(':id')
  async update(
    @InOrg() ctx: Ctx,
    @Param('list') listName: string,
    @Param('id') itemId: string,
    @Body() body: unknown,
  ) {
    const list = this.writable(ctx, listName);
    const item = await this.one(list, ctx.org, itemId);
    const input = parse(list.fields.partial(), body);
    if (!Object.keys(input).length) return item;
    const values = await this.prepare(ctx.org, list, input, itemId);
    await this.write(ctx, listName, 'Changed', { ...item, ...input }, [
      this.db.sql(
        `update ${list.table} set ${Object.keys(values)
          .map((c) => `${c} = ?`)
          .join(', ')} where organization_id = ? and id = ?`,
        ...Object.values(values),
        ctx.org.id,
        itemId,
      ),
    ]);
    return this.one(list, ctx.org, itemId);
  }

  @Delete(':id')
  async remove(
    @InOrg() ctx: Ctx,
    @Param('list') listName: string,
    @Param('id') itemId: string,
  ) {
    const list = this.writable(ctx, listName);
    const item = await this.one(list, ctx.org, itemId);
    const key = [ctx.org.id, itemId];
    await this.write(ctx, listName, 'Removed', item, [
      // The tickets of a deleted contact stay, without anything that says who it was (RA 10173).
      ...(list.table === 'contacts'
        ? [
            this.db.sql(
              `update contacts set name = 'Deleted contact', email = 'deleted-' || id, phone = '', user_id = null,
                company_id = null
              where organization_id = ?1 and id = ?2 and (
                exists (select 1 from tickets where organization_id = ?1 and requester_id = ?2)
                or exists (select 1 from ticket_messages where organization_id = ?1 and author_contact_id = ?2))`,
              ...key,
            ),
          ]
        : []),
      this.db.sql(
        `delete from ${list.table} where organization_id = ? and id = ?
        ${list.table === 'contacts' ? `and instr(email, '@') > 0` : ''}`,
        ...key,
      ),
    ]);
  }

  private find(listName: string) {
    return Object.hasOwn(lists, listName) ? lists[listName] : notFound('page');
  }
  private writable({ org, role }: Ctx, listName: string) {
    const list = this.find(listName);
    if (!(list.staffWrite ? isStaff(role) : isAdmin(role))) forbidden();
    if (list.feature) needs(org, list.feature);
    return list;
  }

  // shortcut: sends the whole list, add pages when a company has thousands of contacts
  private async rows(list: List, org: Org, itemId?: string) {
    const fields = [
      ...Object.keys(list.fields.shape),
      ...(list.readOnly ?? []),
    ];
    const rows = await this.db.all<Item>(
      `select id, ${fields.map((f) => `${columnOf(f)} as ${f}`).join(', ')} from ${list.table}
      where organization_id = ? ${itemId ? 'and id = ?' : ''}
      ${list.table === 'contacts' ? `and instr(email, '@') > 0` : ''} order by rowid`,
      org.id,
      ...(itemId ? [itemId] : []),
    );
    for (const row of rows) {
      for (const f of list.json ?? []) row[f] = JSON.parse(row[f] as string);
      for (const f of list.bool ?? []) row[f] = row[f] === 1;
      if (list.table === 'contacts') row.name ??= row.email;
    }
    return rows;
  }
  private async one(list: List, org: Org, itemId: string) {
    const [item] = await this.rows(list, org, itemId);
    return item ?? notFound('item');
  }

  /** Checks what the schema cannot see, then turns fields into columns. */
  private async prepare(
    org: Org,
    list: List,
    input: Record<string, unknown>,
    itemId: string,
  ) {
    for (const [field, table] of Object.entries(list.refs ?? {})) {
      const ids = [...new Set([input[field] ?? []].flat())];
      if (!ids.length) continue;
      const found = await this.db.first<{ n: number }>(
        `select count(*) as n from ${table} where organization_id = ?
          and ${table === 'memberships' ? 'user_id' : 'id'} in (select value from json_each(?))`,
        org.id,
        JSON.stringify(ids),
      );
      if (found!.n !== ids.length)
        fail(400, 'invalid_input', `${field}: choose one from the list.`);
    }
    if (
      list.table === 'contacts' &&
      input.email &&
      (await this.db.first(
        'select 1 from contacts where organization_id = ? and email = ? and id <> ?',
        org.id,
        input.email,
        itemId,
      ))
    )
      fail(409, 'contact_exists', 'Another contact already uses this email.');

    const values = Object.fromEntries(
      Object.entries(input).map(([f, v]) => [
        columnOf(f),
        toColumn(list, f, v),
      ]),
    );
    if (list.table === 'articles') {
      values.updated_at = now();
      if (input.slug !== undefined)
        values.slug = await this.freeSlug(org, input.slug as string, itemId);
    }
    return values;
  }

  private async freeSlug(org: Org, slug: string, itemId: string) {
    const base = slug || 'article';
    const used = await this.db.all<{ slug: string }>(
      'select slug from articles where organization_id = ? and id <> ? and instr(slug, ?) = 1',
      org.id,
      itemId,
      base,
    );
    const taken = new Set(used.map((a) => a.slug));
    let free = base;
    for (let n = 2; taken.has(free); n++) free = `${base}-${n}`;
    return free;
  }

  private write(
    { org, user }: Ctx,
    listName: string,
    verb: string,
    item: Record<string, unknown>,
    statements: D1PreparedStatement[],
  ) {
    const target = item.name ?? item.url ?? item.label;
    return this.db.batch([
      ...statements,
      ...(lists[listName].staffWrite
        ? []
        : [
            this.db.audit(
              org.id,
              user.name,
              `${verb} in ${listName.replaceAll('-', ' ')}`,
              target as string,
            ),
          ]),
    ]);
  }
}

function parse(schema: z.ZodObject, body: unknown): Record<string, unknown> {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  return fail(
    400,
    'invalid_input',
    `${issue.path.map(String).join('.')}: ${issue.message}`,
  );
}

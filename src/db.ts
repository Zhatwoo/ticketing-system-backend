import { Inject, Injectable } from '@nestjs/common';
import { ENV } from './env';
import type { Env } from './env';

export const now = () => Math.floor(Date.now() / 1000);
export const newId = () => crypto.randomUUID();

const PAGE_SIZE = 25;
type Dated = { id: string; createdAt: number };

@Injectable()
export class Db {
  constructor(@Inject(ENV) private readonly env: Env) {}

  sql(query: string, ...values: unknown[]) {
    return this.env.DB.prepare(query).bind(...values);
  }
  async all<T>(query: string, ...values: unknown[]) {
    return (await this.sql(query, ...values).all<T>()).results;
  }
  first<T>(query: string, ...values: unknown[]) {
    return this.sql(query, ...values).first<T>();
  }
  /** All or nothing: D1 has no other transaction. */
  batch(statements: D1PreparedStatement[]) {
    return this.env.DB.batch(statements);
  }

  /** `organizationId` is null for what a platform admin did. */
  audit(
    organizationId: string | null,
    actor: string,
    action: string,
    target: string,
  ) {
    return this.sql(
      'insert into audit_logs (id, organization_id, actor, action, target) values (?, ?, ?, ?, ?)',
      newId(),
      organizationId,
      actor,
      action,
      target,
    );
  }

  /**
   * One page, newest first. `query` ends in its "where" conditions. The cursor is the last row's time and id, so
   * rows added meanwhile neither repeat nor hide others.
   */
  async page<T extends Dated>(
    query: string,
    values: unknown[],
    cursor: string | undefined,
    column = 'created_at',
    id = 'id',
    timeOf: (row: T) => number = (row) => row.createdAt,
  ) {
    const [, time, last] = /^(\d+)\.(.+)$/.exec(cursor ?? '') ?? [];
    const rows = await this.all<T>(
      `${query} ${last ? `and (${column}, ${id}) < (?, ?)` : ''}
      order by ${column} desc, ${id} desc limit ${PAGE_SIZE + 1}`,
      ...values,
      ...(last ? [Number(time), last] : []),
    );
    const items = rows.slice(0, PAGE_SIZE);
    const end = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > PAGE_SIZE && end ? `${timeOf(end)}.${end.id}` : null,
    };
  }
}

export const sha256 = async (text: string) =>
  Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  ).toString('hex');

/** 256 random bits, safe in a link. */
export const newSecret = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

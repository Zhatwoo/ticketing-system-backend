import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db';
import { InOrg, WhileSuspended } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { cursorQuery, id } from '../validation';
import type { CursorQuery } from '../validation';

const read = z.object({ ids: z.array(id).max(100).optional() });

@WhileSuspended()
@Controller('orgs/:org/notifications')
export class NotificationsController {
  constructor(private readonly db: Db) {}

  @Get()
  async list(
    @InOrg() { org, user }: Ctx,
    @Query({ schema: cursorQuery }) { cursor }: CursorQuery,
  ) {
    const [page, count] = await Promise.all([
      this.db.page<{ id: string; createdAt: number; isRead: number }>(
        `select id, text, ticket_number as ticketNumber, is_read as isRead, created_at as createdAt
        from notifications where organization_id = ? and user_id = ?`,
        [org.id, user.id],
        cursor,
      ),
      this.db.first<{ unread: number }>(
        'select count(*) as unread from notifications where organization_id = ? and user_id = ? and is_read = 0',
        org.id,
        user.id,
      ),
    ]);
    return {
      items: page.items.map((n) => ({ ...n, isRead: n.isRead === 1 })),
      nextCursor: page.nextCursor,
      unread: count!.unread,
    };
  }

  /** Without ids, marks everything as read. */
  @Post('read')
  async read(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: read }) { ids }: z.infer<typeof read>,
  ) {
    await this.db
      .sql(
        `update notifications set is_read = 1 where organization_id = ? and user_id = ? and is_read = 0
        ${ids ? 'and id in (select value from json_each(?))' : ''}`,
        org.id,
        user.id,
        ...(ids ? [JSON.stringify(ids)] : []),
      )
      .run();
  }
}

import { Body, Controller, Get, Put } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import type { User } from '../auth/auth.guard';
import { Db } from '../db';
import { notificationEvents } from '../notifications/outbox';

const preferences = z.partialRecord(
  z.enum(notificationEvents),
  z.object({ inApp: z.boolean(), email: z.boolean() }),
);

@Controller('me')
export class MeController {
  constructor(private readonly db: Db) {}

  @Get()
  async get(@CurrentUser() user: User) {
    const saved = await this.db.first<{
      isAdmin: number;
      preferences: string | null;
    }>(
      `select exists (select 1 from platform_admins where user_id = ?1) as isAdmin,
        (select preferences from notification_preferences where user_id = ?1) as preferences`,
      user.id,
    );
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      twoFactorEnabled: user.twoFactorEnabled ?? false,
      isPlatformAdmin: saved!.isAdmin === 1,
      // Only what the person changed: the web app fills in the rest as "on".
      notificationPreferences: JSON.parse(saved!.preferences ?? '{}') as object,
    };
  }

  /** Staff see the count of every open ticket, requesters only their own. */
  @Get('organizations')
  organizations(@CurrentUser() user: User) {
    return this.db.all(
      `select o.slug, o.name, m.role,
        (select count(*) from tickets t
          where t.organization_id = m.organization_id
            and t.status not in ('resolved', 'closed')
            and (m.role in ('owner', 'admin', 'agent') or exists (
              select 1 from contacts c
              where c.organization_id = t.organization_id and c.id = t.requester_id and c.user_id = m.user_id))
        ) as openTickets
      from memberships m join organizations o on o.id = m.organization_id
      where m.user_id = ? and m.is_active = 1
      order by o.name`,
      user.id,
    );
  }

  @Put('notification-preferences')
  async savePreferences(
    @CurrentUser() user: User,
    @Body({ schema: preferences }) input: z.infer<typeof preferences>,
  ) {
    await this.db
      .sql(
        `insert into notification_preferences (user_id, preferences) values (?, ?)
        on conflict (user_id) do update set preferences = excluded.preferences`,
        user.id,
        JSON.stringify(input),
      )
      .run();
  }
}

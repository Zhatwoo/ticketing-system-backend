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

  /** Everything about this person that they may read anyway. Internal notes of others are not theirs. */
  @Get('export')
  async export(@CurrentUser() user: User) {
    const all = (query: string) => this.db.all(query, user.id);
    const mine = `from tickets t join contacts c on c.organization_id = t.organization_id and c.id = t.requester_id
      join organizations o on o.id = t.organization_id`;
    const [
      [account],
      sessions,
      companies,
      contacts,
      tickets,
      conversations,
      written,
      files,
      notifications,
      [preferences],
    ] = await Promise.all([
      all(
        `select name, email, emailVerified, twoFactorEnabled, createdAt from "user" where id = ?`,
      ),
      all(
        'select createdAt, expiresAt, ipAddress, userAgent from session where userId = ?',
      ),
      all(
        `select o.name, o.slug, m.role, m.is_active as isActive from memberships m
        join organizations o on o.id = m.organization_id where m.user_id = ?`,
      ),
      all(
        `select o.name as company, c.name, c.email, c.phone, c.created_at as createdAt from contacts c
        join organizations o on o.id = c.organization_id where c.user_id = ?`,
      ),
      all(
        `select o.name as company, t.number, t.subject, t.status, t.custom_fields as customFields,
          t.rating_score as ratingScore, t.rating_comment as ratingComment, t.created_at as createdAt
        ${mine} where c.user_id = ? order by t.created_at`,
      ),
      all(
        `select o.name as company, t.number, m.author_contact_id is not null as isMine, m.body, m.created_at as createdAt
        ${mine} join ticket_messages m on m.organization_id = t.organization_id and m.ticket_id = t.id
        where c.user_id = ? and m.is_internal = 0 order by m.created_at`,
      ),
      all(
        `select o.name as company, t.number, m.body, m.is_internal as isInternal, m.created_at as createdAt
        from ticket_messages m join tickets t on t.id = m.ticket_id join organizations o on o.id = m.organization_id
        where m.author_user_id = ? order by m.created_at`,
      ),
      all(
        `select file_name as fileName, size, content_type as contentType, created_at as createdAt
        from attachments where uploaded_by = ? order by created_at`,
      ),
      all(
        'select text, created_at as createdAt from notifications where user_id = ? order by created_at',
      ),
      all('select preferences from notification_preferences where user_id = ?'),
    ]);
    return {
      account,
      sessions,
      companies,
      contacts,
      tickets,
      conversations,
      repliesAsStaff: written,
      files,
      notifications,
      notificationPreferences: preferences ?? null,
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

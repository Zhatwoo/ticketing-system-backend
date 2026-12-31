import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, newId, now } from '../db';
import { BACKGROUND, ENV } from '../env';
import type { Background, Env } from '../env';
import type { TemplateId } from '../orgs/defaults';
import type { Org } from '../orgs/orgs.service';
import { sendEmail } from './send-email';

export const notificationEvents = [
  'new_ticket',
  'assigned',
  'requester_reply',
  'mention',
  'sla_warning',
  'agent_reply',
  'resolved',
] as const;
export type NotificationEvent = (typeof notificationEvents)[number];
type Preferences = Partial<
  Record<NotificationEvent, { inApp: boolean; email: boolean }>
>;

export type Notice = {
  event: NotificationEvent;
  /** User ids. */
  to: string[];
  text: string;
  number: number | null;
};
export type Requester = {
  name: string;
  email: string;
  /** Null for people without an account. */
  userId: string | null;
};
export const webhookEvents = [
  'ticket.created',
  'ticket.updated',
  'ticket.replied',
  'ticket.resolved',
] as const;
export type WebhookEvent = (typeof webhookEvents)[number];

/** Starts the address that takes replies to one ticket. A company's address never has a "+". */
export const REPLY = 'reply+';
export const mailDomain = (env: Env) => env.EMAIL_FROM.split('@').at(-1)!;

/** Requesters hear about these through the company's own email templates instead. */
const templated = new Set<NotificationEvent>(['agent_reply', 'resolved']);

/** Everything that leaves a request for someone else: in-app notifications, emails, webhooks and live updates. */
@Injectable()
export class Outbox {
  private readonly log = new Logger(Outbox.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(BACKGROUND) private readonly background: Background,
    private readonly db: Db,
  ) {}

  /** A failure here is logged, never shown: the change itself is already saved. */
  private later(what: string, work: Promise<unknown>) {
    this.background(
      work.catch((error: unknown) =>
        this.log.error(`${what}: ${String(error)}`),
      ),
    );
  }

  mail(
    to: string,
    subject: string,
    text: string,
    from?: { name: string; replyTo: string },
    automatic = true,
  ) {
    // The contact was erased.
    if (!to.includes('@')) return;
    this.later(
      'Email not sent',
      sendEmail(this.env, {
        fromName: from?.name,
        to,
        subject,
        text,
        replyTo: from?.replyTo,
        // Tells other mail systems not to answer, or two of them could keep answering each other.
        ...(automatic && { headers: { 'Auto-Submitted': 'auto-generated' } }),
      }),
    );
  }

  /** `actorId` is never told about what they did themselves. */
  async notify(org: Org, actorId: string | null, notices: Notice[]) {
    const ids = new Set(notices.flatMap((n) => n.to));
    if (actorId) ids.delete(actorId);
    if (!ids.size) return;
    const people = await this.db.all<{
      id: string;
      email: string;
      preferences: string | null;
    }>(
      `select u.id, u.email, p.preferences from "user" u
      join memberships m on m.user_id = u.id and m.organization_id = ? and m.is_active = 1
      left join notification_preferences p on p.user_id = u.id
      where u.id in (select value from json_each(?))`,
      org.id,
      JSON.stringify([...ids]),
    );

    const rows: D1PreparedStatement[] = [];
    for (const person of people) {
      const preferences = JSON.parse(person.preferences ?? '{}') as Preferences;
      for (const n of notices) {
        if (!n.to.includes(person.id)) continue;
        // Everything is on until the person turns it off.
        const { inApp, email } = preferences[n.event] ?? {
          inApp: true,
          email: true,
        };
        if (inApp)
          rows.push(
            this.db.sql(
              'insert into notifications (id, organization_id, user_id, text, ticket_number, created_at) values (?, ?, ?, ?, ?, ?)',
              newId(),
              org.id,
              person.id,
              n.text,
              n.number,
              now(),
            ),
          );
        if (email && !templated.has(n.event))
          this.mail(
            person.email,
            n.text,
            `${n.text}\n\n${this.env.WEB_ORIGIN}/app/${org.slug}/${n.number === null ? 'dashboard' : `tickets/${n.number}`}\n\nYou can change these emails on your account page.`,
          );
      }
    }
    if (rows.length) await this.db.batch(rows);
  }

  /** One of the emails an admin can edit on the Email settings page. */
  async mailRequester(
    org: Org,
    ticket: { id: string; number: number; subject: string },
    requester: Requester,
    templateId: TemplateId,
    message = '',
  ) {
    const event = {
      received: null,
      reply: 'agent_reply',
      resolved: 'resolved',
    }[templateId] as NotificationEvent | null;
    if (event && requester.userId) {
      const saved = await this.db.first<{ preferences: string }>(
        'select preferences from notification_preferences where user_id = ?',
        requester.userId,
      );
      const preferences = JSON.parse(saved?.preferences ?? '{}') as Preferences;
      if (preferences[event]?.email === false) return;
    }
    const template = org.templates.find((t) => t.id === templateId);
    const secret = await this.db.first<{ token: string }>(
      'select reply_token as token from tickets where organization_id = ? and id = ?',
      org.id,
      ticket.id,
    );
    if (!template || !secret) return;
    const url = `${this.env.WEB_ORIGIN}/portal/${org.slug}/tickets/${ticket.number}`;
    const values: Record<string, string> = {
      'ticket.subject': ticket.subject,
      'ticket.number': String(ticket.number),
      'ticket.url': url,
      'ticket.ratingUrl': url,
      'requester.name': requester.name,
      'message.body': message,
    };
    this.mail(
      requester.email,
      fill(template.subject, values),
      `${fill(template.body, values)}\n\n${signatureOf(org)}`,
      {
        name: org.name,
        replyTo: `${REPLY}${secret.token}@${mailDomain(this.env)}`,
      },
      templateId !== 'reply',
    );
  }

  /** Tells the company's own systems. Not retried, so a receiver that is down misses the event. */
  webhook(org: Org, events: WebhookEvent[], ticket: object) {
    if (org.features.includes('webhooks'))
      this.later('Webhook not sent', this.sendWebhooks(org, events, ticket));
  }
  private async sendWebhooks(org: Org, events: WebhookEvent[], ticket: object) {
    const hooks = await this.db.all<{ url: string; events: string }>(
      'select url, events from webhooks where organization_id = ? and is_active = 1',
      org.id,
    );
    await Promise.allSettled(
      hooks.flatMap(({ url, events: wanted }) =>
        events
          .filter((event) => (JSON.parse(wanted) as string[]).includes(event))
          .map((event) =>
            fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                id: newId(),
                event,
                createdAt: now(),
                ticket,
              }),
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
            }),
          ),
      ),
    );
  }

  /** Makes every open page of this company load again. The signal carries no data. */
  refresh(organizationId: string) {
    const rooms = this.env.ROOMS;
    if (rooms)
      this.later(
        'Live update not sent',
        rooms
          .get(rooms.idFromName(organizationId))
          .fetch('https://room/changed', { method: 'POST' }),
      );
  }
}

export const signatureOf = (org: Org) =>
  org.emailSignature ?? `The ${org.name} support team`;

/** Fills `{{name}}`. One pass, so text a person typed is never filled in itself. */
export const fill = (text: string, values: Record<string, string>) =>
  text.replace(
    /{{\s*([\w.]+)\s*}}/g,
    (whole, name: string) => values[name] ?? whole,
  );

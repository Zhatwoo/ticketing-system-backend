import { Inject, Injectable, Logger } from '@nestjs/common';
import PostalMime from 'postal-mime';
import type { Email } from 'postal-mime';
import { Db, now } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { Outbox, REPLY } from '../notifications/outbox';
import type { Ctx } from '../orgs/access';
import { OrgsService } from '../orgs/orgs.service';
import { email as emailAddress } from '../validation';
import { htmlToText, withoutQuote } from './email-text';
import { MAX_FILE_SIZE, acceptedType, saveFile } from './files';
import { TicketsService } from './tickets.service';

/** What this needs from a ForwardableEmailMessage. */
export type Incoming = Pick<
  ForwardableEmailMessage,
  'from' | 'to' | 'headers' | 'raw' | 'setReject'
>;

const MAX_TEXT = 48_000;
const MAX_FILES = 20;
const MAX_PER_HOUR = 30;
// Gmail sends the link that turns forwarding on from here, and the admin has to see it.
const GMAIL_SETUP = 'forwarding-noreply@google.com';

/** Out-of-office answers, bounces and mass mail. Answering them could go on forever. */
const isAutomatic = ({ from, headers }: Incoming) =>
  !from ||
  from === '<>' ||
  !/^\s*(no\s*(;|$)|$)/i.test(headers.get('auto-submitted') ?? '') ||
  /bulk|junk|auto_reply/i.test(headers.get('precedence') ?? '') ||
  headers.has('x-autoreply') ||
  headers.has('x-autorespond');

/** Turns emails into tickets and replies. Cloudflare Email Routing hands every email of the domain to worker.ts. */
@Injectable()
export class InboundService {
  private readonly log = new Logger(InboundService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
    private readonly orgs: OrgsService,
    private readonly tickets: TicketsService,
    private readonly outbox: Outbox,
  ) {}

  /** A refusal goes back to the sender's mail system. An error does too, and that system tries again later. */
  async receive(message: Incoming) {
    const email = await PostalMime.parse(message.raw);
    // Not the envelope's sender: forwarding a mailbox replaces that one.
    const sender = emailAddress.safeParse(email.from?.address);
    if (!sender.success)
      return message.setReject('The From address is not valid.');
    const from = sender.data;
    if (
      from === this.env.EMAIL_FROM.toLowerCase() ||
      (isAutomatic(message) && from !== GMAIL_SETUP)
    )
      return this.log.log('Ignored an automatic email');

    const to = message.to.toLowerCase();
    // Nobody reads it, and a company could have the same name.
    if (to === this.env.EMAIL_FROM.toLowerCase())
      return message.setReject('This address does not take emails.');
    const local = to.split('@')[0];
    const ticket = local.startsWith(REPLY)
      ? await this.ticketOf(local.slice(REPLY.length))
      : null;
    // Knowing the address is not enough: replies can be forwarded to other people.
    if (ticket && ticket.email.toLowerCase() !== from)
      return message.setReject(
        'Only the person who sent this ticket can reply to it. Use the address that got our email.',
      );
    const org = await (ticket
      ? this.orgs.find('id', ticket.organizationId)
      : this.orgs.find('slug', local));
    if (!org) return message.setReject('This address does not exist.');

    const messageId = email.messageId?.slice(0, 500) || null;
    const [seen, contact] = await Promise.all([
      this.db.first(
        'select 1 from ticket_messages where organization_id = ? and email_message_id = ?',
        org.id,
        messageId,
      ),
      this.db.first<{ id: string; userId: string | null; recent: number }>(
        `select c.id, c.user_id as userId,
          (select count(*) from tickets t join ticket_messages m
            on m.organization_id = t.organization_id and m.ticket_id = t.id
            where t.organization_id = c.organization_id and t.requester_id = c.id
              and m.author_contact_id = c.id and m.created_at > ?) as recent
        from contacts c where c.organization_id = ? and c.email = ?`,
        now() - 60 * 60,
        org.id,
        from,
      ),
    ]);
    if (seen) return;
    if (contact && contact.recent >= MAX_PER_HOUR)
      return message.setReject('Too many emails. Try again in an hour.');

    const ctx: Ctx = {
      org,
      role: 'customer',
      user: {
        id: contact?.userId ?? contact?.id ?? '',
        name: (email.from?.name || from.split('@')[0])
          .replace(/\s+/g, ' ')
          .slice(0, 100),
        email: from,
        emailVerified: false,
        twoFactorEnabled: false,
      },
    };
    const { text, attachmentIds } = await this.contentOf(
      org.id,
      email,
      ticket !== null,
    );
    if (ticket?.openNumber)
      await this.tickets.reply(
        ctx,
        ticket.openNumber,
        { body: text, isInternal: false, attachmentIds },
        { messageId },
      );
    else
      await this.tickets.create(
        ctx,
        {
          subject:
            (email.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) ||
            '(no subject)',
          description: text,
          attachmentIds,
          followUpTo: ticket?.number,
        },
        { messageId },
      );
    this.outbox.refresh(org.id);
  }

  /** `openNumber` is where the reply goes. Null when that ticket is closed, so the reply starts a follow-up. */
  private ticketOf(token: string) {
    return this.db.first<{
      organizationId: string;
      number: number;
      email: string;
      openNumber: number | null;
    }>(
      `with recursive chain (id, depth) as (
          select id, 0 from tickets where reply_token = ?
          union all
          select t.merged_into_id, depth + 1 from chain join tickets t on t.id = chain.id
          where t.merged_into_id is not null and depth < 10
        )
        select t.organization_id as organizationId, t.number, c.email, (
          select last.number from chain join tickets last on last.id = chain.id
          where last.merged_into_id is null and last.status <> 'closed' and last.requester_id = t.requester_id
        ) as openNumber
        from chain join tickets t on t.id = chain.id and chain.depth = 0
        join contacts c on c.organization_id = t.organization_id and c.id = t.requester_id`,
      token,
    );
  }

  /** The text of the email with its files saved. What could not be kept is named in the text. */
  private async contentOf(
    organizationId: string,
    email: Email,
    isReply: boolean,
  ) {
    const full = (email.text?.trim() || htmlToText(email.html ?? '')).trim();
    let text = isReply
      ? withoutQuote(full, this.env.EMAIL_FROM.toLowerCase())
      : full;
    const attachmentIds: string[] = [];
    const leftOut: string[] = [];
    for (const { filename, mimeType, content } of email.attachments) {
      const name = filename || 'file';
      const type = acceptedType(name, mimeType);
      // Without attachmentEncoding the parser gives bytes, never text.
      const bytes = new Uint8Array(content as ArrayBuffer);
      if (
        type &&
        bytes.byteLength > 0 &&
        bytes.byteLength <= MAX_FILE_SIZE &&
        attachmentIds.length < MAX_FILES
      ) {
        const file = await saveFile(
          this.env,
          this.db,
          organizationId,
          null,
          name,
          type,
          bytes,
        );
        attachmentIds.push(file.id);
      } else leftOut.push(name);
    }
    if (text.length > MAX_TEXT)
      text = `${text.slice(0, MAX_TEXT)}\n\n[The rest of this email was too long and was left out.]`;
    if (leftOut.length)
      text += `\n\n[Files left out because of their size or type: ${leftOut.join(', ').slice(0, 1000)}]`;
    return { text: text.trim() || '(This email has no text.)', attachmentIds };
  }
}

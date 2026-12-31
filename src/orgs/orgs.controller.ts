import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, Public } from '../auth/auth.guard';
import type { User } from '../auth/auth.guard';
import { Db, newId, newSecret, now, sha256 } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { fail, forbidden, notFound } from '../errors';
import { Outbox } from '../notifications/outbox';
import { attachmentUrl } from '../tickets/tickets.service';
import { email, id, line } from '../validation';
import { Access, InOrg } from './access';
import type { Ctx } from './access';
import { contactStatement } from './contacts';
import { DAY, TRIAL_DAYS, defaultCategories, isStaff } from './defaults';
import type { Role } from './defaults';
import { checkFirstSeats, checkSeats } from './seats';

const INVITE_DAYS = 7;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const businessHours = z
  .array(
    z
      .object({
        day: z.number().int().min(0).max(6),
        isOpen: z.boolean(),
        opensAt: time,
        closesAt: time,
      })
      .refine((d) => !d.isOpen || d.opensAt < d.closesAt, {
        message: 'Closing time must be after opening time.',
      }),
  )
  .length(7)
  .refine((days) => new Set(days.map((d) => d.day)).size === 7, {
    message: 'Send each day of the week once.',
  });
const timezone = z.string().refine(
  (zone) => {
    try {
      return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone }));
    } catch {
      return false;
    }
  },
  { message: 'Choose a time zone from the list.' },
);
const invitedRole = z.enum(['admin', 'agent', 'employee', 'customer']);
const invite = z.object({ email, role: invitedRole });
const newOrganization = z.object({
  name: line(100),
  slug: z
    .string()
    .max(50)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, {
      message: 'Use small letters, numbers and single dashes.',
    }),
  timezone,
  supportEmail: email,
  businessHours,
  invites: z.array(invite).max(50),
});
const settings = z
  .object({
    name: line(100),
    color: z.string().regex(/^#[0-9a-f]{6}$/i),
    timezone,
    supportEmail: email,
    businessHours,
    logoUrl: z.string().max(300).nullable(),
  })
  .partial();
const memberChanges = z.object({
  role: z.enum(['owner', ...invitedRole.options]).optional(),
  isActive: z.boolean().optional(),
});
const newOwner = z.object({ memberId: id });

@Controller()
export class OrgsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
    private readonly outbox: Outbox,
  ) {}

  @Post('organizations')
  async create(
    @CurrentUser() user: User,
    @Body({ schema: newOrganization }) input: z.infer<typeof newOrganization>,
  ) {
    const taken = () =>
      fail(
        409,
        'slug_taken',
        'Another company already uses this address. Choose a different one.',
      );
    const [exists, trial] = await Promise.all([
      this.db.first('select 1 from organizations where slug = ?', input.slug),
      this.db.first<{ agent_limit: number | null }>(
        `select agent_limit from plans where id = 'trial'`,
      ),
    ]);
    if (exists) taken();
    const invites = [
      ...new Map(input.invites.map((i) => [i.email, i])).values(),
    ].filter((i) => i.email !== user.email);
    checkFirstSeats(
      trial?.agent_limit ?? null,
      invites.map((i) => i.role),
    );

    const org = { id: newId(), name: input.name };
    const open = await Promise.all(
      invites.map((i) => this.invitation(org, user, i)),
    );
    try {
      await this.db.batch([
        this.db.sql(
          `insert into organizations (id, name, slug, timezone, support_email, business_hours, ends_at)
          values (?, ?, ?, ?, ?, ?, ?)`,
          org.id,
          input.name,
          input.slug,
          input.timezone,
          input.supportEmail,
          JSON.stringify(input.businessHours),
          now() + TRIAL_DAYS * DAY,
        ),
        this.db.sql(
          `insert into memberships (organization_id, user_id, role) values (?, ?, 'owner')`,
          org.id,
          user.id,
        ),
        ...defaultCategories.map((name) =>
          this.db.sql(
            'insert into categories (id, organization_id, name) values (?, ?, ?)',
            newId(),
            org.id,
            name,
          ),
        ),
        ...open.map((i) => i.statement),
      ]);
    } catch (error) {
      // Someone took the address after the check above.
      if (String(error).includes('organizations.slug')) taken();
      throw error;
    }
    open.forEach((i) => i.send());
    return { slug: input.slug };
  }

  @Get('orgs/:org')
  get(@InOrg() { org, role }: Ctx) {
    const { id: orgId, name, slug, logoUrl, color, timezone: zone } = org;
    return {
      id: orgId,
      name,
      slug,
      logoUrl,
      color,
      timezone: zone,
      supportEmail: org.supportEmail,
      businessHours: org.businessHours,
      subscription: { status: org.status, plan: org.plan, endsAt: org.endsAt },
      features: org.features,
      role,
    };
  }

  @Access('admin')
  @Patch('orgs/:org')
  async update(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: settings }) input: z.infer<typeof settings>,
  ) {
    if (input.logoUrl) {
      // The logo is public, so it must be a file this company uploaded as one, never one from a ticket.
      const file = await this.db.first<{ id: string }>(
        `select id from attachments where organization_id = ? and id = ? and message_id is null
          and content_type like 'image/%'`,
        org.id,
        input.logoUrl.split('/').at(-1),
      );
      if (!file || attachmentUrl(org.slug, file.id) !== input.logoUrl)
        fail(400, 'invalid_input', 'Upload the logo again.');
    }
    const columns = {
      name: input.name,
      color: input.color,
      timezone: input.timezone,
      support_email: input.supportEmail,
      business_hours:
        input.businessHours && JSON.stringify(input.businessHours),
      logo_url: input.logoUrl,
    };
    const changed = Object.entries(columns).filter(([, v]) => v !== undefined);
    if (!changed.length) return;
    await this.db.batch([
      this.db.sql(
        `update organizations set ${changed.map(([c]) => `${c} = ?`).join(', ')} where id = ?`,
        ...changed.map(([, v]) => v),
        org.id,
      ),
      this.db.audit(
        org.id,
        user.name,
        'Changed company settings',
        Object.keys(input).join(', '),
      ),
    ]);
  }

  @Access('owner')
  @Post('orgs/:org/transfer-ownership')
  async transfer(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: newOwner }) { memberId }: z.infer<typeof newOwner>,
  ) {
    const next = await this.member(org.id, memberId);
    if (!next.isActive || !isStaff(next.role)) notFound('member');
    if (memberId === user.id) return;
    const setRole =
      'update memberships set role = ? where organization_id = ? and user_id = ?';
    await this.db.batch([
      this.db.sql(setRole, 'admin', org.id, user.id),
      this.db.sql(setRole, 'owner', org.id, memberId),
      this.db.audit(org.id, user.name, 'Transferred ownership', next.name),
    ]);
  }

  // ---------------------------------------------------------------- members

  private async member(organizationId: string, userId: string) {
    const found = await this.db.first<{
      name: string;
      role: Role;
      isActive: number;
    }>(
      `select u.name, m.role, m.is_active as isActive from memberships m join "user" u on u.id = m.user_id
      where m.organization_id = ? and m.user_id = ?`,
      organizationId,
      userId,
    );
    return found ?? notFound('member');
  }

  @Access('staff')
  @Get('orgs/:org/members')
  async members(@InOrg() { org }: Ctx) {
    const [members, teams] = await Promise.all([
      this.db.all<{ id: string; isActive: number }>(
        `select u.id, u.name, u.email, m.role, m.is_active as isActive
        from memberships m join "user" u on u.id = m.user_id where m.organization_id = ? order by m.rowid`,
        org.id,
      ),
      this.db.all<{ id: string; member_ids: string }>(
        'select id, member_ids from teams where organization_id = ? order by rowid',
        org.id,
      ),
    ]);
    const lists = teams.map((t) => ({
      id: t.id,
      memberIds: JSON.parse(t.member_ids) as string[],
    }));
    return members.map((m) => ({
      ...m,
      isActive: m.isActive === 1,
      teamIds: lists.filter((t) => t.memberIds.includes(m.id)).map((t) => t.id),
    }));
  }

  @Access('admin')
  @Patch('orgs/:org/members/:id')
  async updateMember(
    @InOrg() { org, user }: Ctx,
    @Param('id') memberId: string,
    @Body({ schema: memberChanges }) input: z.infer<typeof memberChanges>,
  ) {
    const member = await this.member(org.id, memberId);
    // Ownership only moves through "Transfer ownership".
    if (member.role === 'owner' || input.role === 'owner') forbidden();
    const role = input.role ?? member.role;
    const isActive = input.isActive ?? member.isActive === 1;
    const hadSeat = member.isActive === 1 && isStaff(member.role);
    if (isActive && isStaff(role) && !hadSeat)
      await checkSeats(this.db, org, role);
    await this.db.batch([
      this.db.sql(
        'update memberships set role = ?, is_active = ? where organization_id = ? and user_id = ?',
        role,
        isActive ? 1 : 0,
        org.id,
        memberId,
      ),
      // A requester cannot work on tickets. A deactivated agent keeps theirs, in case they come back.
      ...(isStaff(role)
        ? []
        : [
            this.db.sql(
              `update tickets set assignee_id = null where organization_id = ? and assignee_id = ?
                and status not in ('resolved', 'closed')`,
              org.id,
              memberId,
            ),
          ]),
      this.db.audit(org.id, user.name, 'Changed a member', member.name),
    ]);
  }

  // ---------------------------------------------------------------- invitations

  /** Only the emailed link holds the token; the database keeps its hash. */
  private async invitation(
    org: { id: string; name: string },
    by: User,
    { email: to, role }: z.infer<typeof invite>,
  ) {
    const token = newSecret();
    const row = {
      id: newId(),
      email: to,
      role,
      expiresAt: now() + INVITE_DAYS * DAY,
    };
    return {
      row,
      statement: this.db.sql(
        `insert into invitations (id, organization_id, email, role, token_hash, invited_by, expires_at)
        values (?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        org.id,
        to,
        role,
        await sha256(token),
        by.name,
        row.expiresAt,
      ),
      send: () =>
        this.outbox.mail(
          to,
          `Join ${org.name} on SISTEAM`,
          `${by.name} invited you to join ${org.name}.\n\nOpen this link to accept:\n\n${this.env.WEB_ORIGIN}/invite/${token}\n\nIt works for ${INVITE_DAYS} days. If you did not expect this, ignore this email.`,
        ),
    };
  }

  @Access('admin')
  @Get('orgs/:org/invitations')
  invitations(@InOrg() { org }: Ctx) {
    return this.db.all(
      `select id, email, role, expires_at as expiresAt from invitations
      where organization_id = ? and expires_at > ? order by rowid`,
      org.id,
      now(),
    );
  }

  @Access('admin')
  @Post('orgs/:org/invitations')
  async invite(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: invite }) input: z.infer<typeof invite>,
  ) {
    const known = await this.db.first(
      `select 1 from memberships m join "user" u on u.id = m.user_id where m.organization_id = ?1 and u.email = ?2
      union all select 1 from invitations where organization_id = ?1 and email = ?2 and expires_at > ?3`,
      org.id,
      input.email,
      now(),
    );
    if (known)
      fail(
        409,
        'already_member',
        'This person is already a member or has an open invitation.',
      );
    await checkSeats(this.db, org, input.role);
    const { row, statement, send } = await this.invitation(org, user, input);
    await this.db.batch([
      this.db.sql(
        'delete from invitations where organization_id = ? and email = ? and expires_at <= ?',
        org.id,
        input.email,
        now(),
      ),
      statement,
      this.db.audit(org.id, user.name, 'Invited a member', input.email),
    ]);
    send();
    return row;
  }

  @Access('admin')
  @Delete('orgs/:org/invitations/:id')
  async revoke(@InOrg() { org }: Ctx, @Param('id') invitationId: string) {
    await this.db
      .sql(
        'delete from invitations where organization_id = ? and id = ?',
        org.id,
        invitationId,
      )
      .run();
  }

  private async opened(token: string) {
    const found = await this.db.first<{
      id: string;
      organizationId: string;
      organizationName: string;
      slug: string;
      invitedBy: string;
      email: string;
      role: Role;
      expiresAt: number;
    }>(
      `select i.id, o.id as organizationId, o.name as organizationName, o.slug, i.invited_by as invitedBy, i.email,
        i.role, i.expires_at as expiresAt
      from invitations i join organizations o on o.id = i.organization_id
      where i.token_hash = ? and i.expires_at > ?`,
      await sha256(token),
      now(),
    );
    return (
      found ??
      fail(404, 'not_found', 'This invitation has expired or was already used.')
    );
  }

  @Public()
  @Get('invitations/:token')
  async preview(@Param('token') token: string) {
    const { organizationName, invitedBy, email, role, expiresAt } =
      await this.opened(token);
    return { organizationName, invitedBy, email, role, expiresAt };
  }

  @Post('invitations/:token/accept')
  async accept(@CurrentUser() user: User, @Param('token') token: string) {
    const invitation = await this.opened(token);
    if (invitation.email.toLowerCase() !== user.email.toLowerCase())
      fail(
        403,
        'wrong_account',
        `This invitation is for ${invitation.email}. Log in with that email.`,
      );
    await this.db.batch([
      // They may have joined through the portal meanwhile. An owner stays the owner.
      this.db.sql(
        `insert into memberships (organization_id, user_id, role) values (?, ?, ?)
        on conflict (organization_id, user_id) do update set role = excluded.role, is_active = 1 where role <> 'owner'`,
        invitation.organizationId,
        user.id,
        invitation.role,
      ),
      contactStatement(
        this.db,
        invitation.organizationId,
        user.email,
        user.name,
      ),
      this.db.sql('delete from invitations where id = ?', invitation.id),
    ]);
    return { slug: invitation.slug };
  }
}

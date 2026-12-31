import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { SignedInRequest, User } from '../auth/auth.guard';
import { Db } from '../db';
import { fail, forbidden, notFound } from '../errors';
import { isAdmin, isStaff } from './defaults';
import type { Feature, Role } from './defaults';
import { OrgsService } from './orgs.service';
import type { Org } from './orgs.service';

/** Who is asking, and in which company. Every query of a company route filters by `org.id`. */
export type Ctx = { org: Org; role: Role; user: User };
/** The same on routes that are open to visitors. */
export type VisitorCtx = { org: Org; role: Role | null; user: User | null };

type Level = 'visitor' | 'member' | 'staff' | 'admin' | 'owner' | 'platform';
const LEVEL = 'accessLevel';
const FEATURE = 'neededFeature';
const WHILE_SUSPENDED = 'whileSuspended';

/** Company routes let any active member in unless they carry this. */
export const Access = (level: Level) => SetMetadata(LEVEL, level);
export const Needs = (feature: Feature) => SetMetadata(FEATURE, feature);
/** Staff may still use it when the company is suspended. */
export const WhileSuspended = () => SetMetadata(WHILE_SUSPENDED, true);

export const InOrg = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<SignedInRequest & { ctx: Ctx }>().ctx,
);

export const needs = (org: Org, feature: Feature) =>
  org.features.includes(feature) ||
  fail(403, 'plan_required', 'Your plan does not include this.');

/** Runs after AuthGuard: finds the company in the URL and the person's role there. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly db: Db,
    private readonly orgs: OrgsService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const read = <T>(key: string) =>
      this.reflector.getAllAndOverride<T | undefined>(key, [
        context.getHandler(),
        context.getClass(),
      ]);
    const request = context
      .switchToHttp()
      .getRequest<SignedInRequest & { ctx: VisitorCtx }>();
    const user = request.user ?? null;
    const level = read<Level>(LEVEL) ?? 'member';

    if (level === 'platform') {
      const admin =
        user &&
        (await this.db.first(
          'select 1 from platform_admins where user_id = ?',
          user.id,
        ));
      if (!admin) return forbidden();
      return user.twoFactorEnabled
        ? true
        : fail(
            403,
            'two_factor_required',
            'Turn on two-factor login on your account page to open the platform area.',
          );
    }

    const slug = request.params.org as string | undefined;
    if (slug === undefined) return true;
    const org = await this.orgs.find('slug', slug);
    if (!org) return notFound('company');

    const role = await this.roleOf(request, org);
    // Same answer as a company that does not exist, so outsiders learn nothing.
    if (level !== 'visitor' && !role) return notFound('company');
    if (
      (level === 'staff' && !isStaff(role)) ||
      (level === 'admin' && !isAdmin(role)) ||
      (level === 'owner' && role !== 'owner')
    )
      return forbidden();

    // A suspended company is read-only for its staff, but requesters can still send tickets.
    if (
      org.status === 'suspended' &&
      request.method !== 'GET' &&
      isStaff(role) &&
      !read(WHILE_SUSPENDED)
    )
      fail(
        403,
        'subscription_suspended',
        'This company is suspended, so nothing can be changed. The owner can pay on the Billing page.',
      );
    const feature = read<Feature>(FEATURE);
    if (feature) needs(org, feature);

    request.ctx = { org, role, user };
    return true;
  }

  private async roleOf(
    { user, apiKey }: SignedInRequest,
    org: Org,
  ): Promise<Role | null> {
    if (apiKey) {
      if (apiKey.organizationId !== org.id) return null;
      needs(org, 'api');
      return 'agent';
    }
    if (!user) return null;
    const member = await this.db.first<{ role: Role }>(
      'select role from memberships where organization_id = ? and user_id = ? and is_active = 1',
      org.id,
      user.id,
    );
    return member?.role ?? null;
  }
}

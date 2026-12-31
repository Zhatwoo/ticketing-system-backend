import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { fromNodeHeaders } from 'better-auth/node';
import type { Request } from 'express';
import { Db, now, sha256 } from '../db';
import { fail, forbidden } from '../errors';
import { AUTH } from './auth';
import type { Auth } from './auth';

export type User = Pick<
  Auth['$Infer']['Session']['user'],
  'id' | 'name' | 'email' | 'emailVerified' | 'twoFactorEnabled'
> & {
  /** Set when a program is asking. It is not a row in "user", so never save its id. */
  isKey?: true;
};
export type SignedInRequest = Request & {
  user?: User;
  apiKey?: { organizationId: string };
};

const IS_PUBLIC = 'isPublic';
const TAKES_KEYS = 'takesApiKeys';
/** Every route needs a session unless it carries this. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Programs may call it with `Authorization: Bearer <API key>`, and count as an agent of that company. */
export const TakesApiKeys = () => SetMetadata(TAKES_KEYS, true);

export const CurrentUser = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<SignedInRequest>().user,
);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(AUTH) private readonly auth: Auth,
    private readonly db: Db,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const has = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [
        context.getHandler(),
        context.getClass(),
      ]);
    const request = context.switchToHttp().getRequest<SignedInRequest>();

    const [, key] =
      /^Bearer (sk_\S+)$/.exec(request.headers.authorization ?? '') ?? [];
    if (key) {
      await this.useKey(request, key);
      return has(TAKES_KEYS) ? true : forbidden();
    }

    // Visitors without a cookie cost no database read.
    const session = request.headers.cookie
      ? await this.auth.api.getSession({
          headers: fromNodeHeaders(request.headers),
        })
      : null;
    if (session) request.user = session.user;
    if (session || has(IS_PUBLIC)) return true;
    return fail(401, 'unauthorized', 'Log in to continue.');
  }

  private async useKey(request: SignedInRequest, key: string) {
    const found = await this.db.first<{
      id: string;
      name: string;
      organizationId: string;
    }>(
      `update api_keys set last_used_at = ? where key_hash = ?
      returning id, name, organization_id as organizationId`,
      now(),
      await sha256(key),
    );
    if (!found) return fail(401, 'unauthorized', 'This API key does not work.');
    request.apiKey = found;
    request.user = {
      id: `key:${found.id}`,
      name: found.name,
      email: '',
      emailVerified: true,
      twoFactorEnabled: false,
      isKey: true,
    };
  }
}

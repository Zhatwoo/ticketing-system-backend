import { handleAsNodeRequest } from 'cloudflare:node';
import { waitUntil } from 'cloudflare:workers';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { createAuth } from './auth/auth';
import type { Auth } from './auth/auth';
import type { Env } from './env';
import { JobsService } from './jobs.service';
import { portalRedirect } from './settings/domains.service';
import { setupApp } from './setup';
import { InboundService } from './tickets/inbound.service';

export { Room } from './realtime/room';

// Only a key that links listen() to handleAsNodeRequest(); no real port is opened.
const PORT = 3000;

async function boot(env: Env) {
  const auth = createAuth(env, waitUntil);
  // rawBody: the PayMongo webhook signature is computed over the unparsed body.
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(env, auth, waitUntil),
    { rawBody: true },
  );
  setupApp(app);
  await app.listen(PORT);
  return { auth, app };
}
let ready: ReturnType<typeof boot> | undefined;
const start = (env: Env) =>
  // A failed start is tried again on the next request instead of failing forever.
  (ready ??= boot(env).catch((error: unknown) => {
    ready = undefined;
    throw error;
  }));

/** Members only. The socket says that something changed, never what. */
async function listen(request: Request, env: Env, auth: Auth, slug: string) {
  const session = await auth.api.getSession({ headers: request.headers });
  const org =
    session &&
    (await env.DB.prepare(
      `select o.id from organizations o join memberships m on m.organization_id = o.id
      where o.slug = ? and m.user_id = ? and m.is_active = 1`,
    )
      .bind(slug, session.user.id)
      .first<{ id: string }>());
  if (!org || !env.ROOMS) return new Response(null, { status: 404 });
  return env.ROOMS.get(env.ROOMS.idFromName(org.id)).fetch(request);
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname, hostname } = new URL(request.url);
    // This Worker has only API routes, so any other page was asked for on a company's own domain.
    if (!pathname.startsWith('/api/')) {
      const portal = await portalRedirect(env, hostname);
      if (portal) return Response.redirect(portal, 302);
    }
    const { auth } = await start(env);
    if (pathname.startsWith('/api/auth/')) return auth.handler(request);
    // Answered here, before Nest: node:http on Workers has no 'upgrade' event.
    const [, slug] = /^\/api\/v1\/orgs\/([^/]+)\/events$/.exec(pathname) ?? [];
    if (slug && request.headers.get('upgrade') === 'websocket')
      return listen(request, env, auth, decodeURIComponent(slug));
    return handleAsNodeRequest(PORT, request);
  },

  async scheduled(_: unknown, env: Env) {
    const { app } = await start(env);
    await app.get(JobsService).run();
  },

  async email(message: ForwardableEmailMessage, env: Env) {
    const { app } = await start(env);
    await app.get(InboundService).receive(message);
  },
};

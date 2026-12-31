import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jest } from '@jest/globals';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { getPlatformProxy } from 'wrangler';
import { AppModule } from './../src/app.module';
import { createAuth } from './../src/auth/auth';
import type { Auth } from './../src/auth/auth';
import type { Env } from './../src/env';
import { JobsService } from './../src/jobs.service';
import { portalRedirect } from './../src/settings/domains.service';
import { setupApp } from './../src/setup';
import { InboundService } from './../src/tickets/inbound.service';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'correct horse battery';

// Jest runs tests in a sandbox whose Date is not the one structuredClone() returns, so Better Auth would miss those dates.
Object.defineProperty(Date, Symbol.hasInstance, {
  value: (v: unknown) => Object.prototype.toString.call(v) === '[object Date]',
});

describe('API (e2e, on a local D1 database)', () => {
  const state = mkdtempSync(join(tmpdir(), 'ticketing-e2e-'));
  let platform: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
  let app: NestExpressApplication;
  let auth: Auth;
  let db: D1Database;
  let env: Env;
  const emails: {
    to: string;
    subject: string;
    text: string;
    replyTo?: string;
    headers?: Record<string, string>;
  }[] = [];
  let pending: Promise<unknown>[] = [];

  beforeAll(async () => {
    execFileSync(
      'npx',
      [
        'wrangler',
        'd1',
        'migrations',
        'apply',
        'DB',
        '--local',
        '--persist-to',
        state,
      ],
      { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } },
    );
    platform = await getPlatformProxy<Env>({
      persist: { path: join(state, 'v3') },
      envFiles: ['.env.example'],
    });
    db = platform.env.DB;
    env = {
      DB: db,
      FILES: platform.env.FILES,
      PAYMONGO_WEBHOOK_SECRET: 'whsk_test',
      EMAIL: {
        send: async (email: (typeof emails)[number]) => emails.push(email),
      },
      EMAIL_FROM: 'no-reply@example.com',
      WEB_ORIGIN: ORIGIN,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      CLOUDFLARE_API_TOKEN: 'token',
      CLOUDFLARE_ZONE_ID: 'zone',
    } as unknown as Env;
    const background = (promise: Promise<unknown>) => pending.push(promise);
    auth = createAuth(env, background);
    const module = await Test.createTestingModule({
      imports: [AppModule.register(env, auth, background)],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({
      rawBody: true,
    });
    setupApp(app);
    await app.init();
  }, 60_000);

  // Each test starts with a fresh rate limit and inbox.
  beforeEach(async () => {
    emails.length = 0;
    await db.exec('delete from rateLimit');
  });

  afterAll(async () => {
    await app?.close();
    await platform?.dispose();
    rmSync(state, { recursive: true, force: true });
  });

  /** Sends a request the way worker.ts does, then waits for the background emails. */
  async function call(path: string, body?: object, cookie = '') {
    const res = await auth.handler(
      new Request(
        path.startsWith('http') ? path : `${ORIGIN}/api/auth${path}`,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            'content-type': 'application/json',
            'cf-connecting-ip': '203.0.113.7',
            origin: ORIGIN,
            cookie,
          },
          body: body && JSON.stringify(body),
        },
      ),
    );
    await Promise.all(pending);
    pending = [];
    const cookies = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    return {
      status: res.status,
      cookies,
      headers: res.headers,
      text: await res.text(),
    };
  }
  const link = () => emails.at(-1)!.text.match(/http\S+/)![0];
  const me = (path = '', cookie = '') =>
    request(app.getHttpServer()).get(`/api/v1/me${path}`).set('Cookie', cookie);

  async function register(email: string) {
    await db.exec('delete from rateLimit');
    await call('/sign-up/email', { name: 'Ana', email, password: PASSWORD });
    const verified = await call(link());
    const { id } = (await me('', verified.cookies).expect(200)).body;
    return { cookie: verified.cookies, id: id as string };
  }

  it('GET /api/v1 allows the frontend origin', () =>
    request(app.getHttpServer())
      .get('/api/v1')
      .set('Origin', ORIGIN)
      .expect('Access-Control-Allow-Origin', ORIGIN)
      .expect(200)
      .expect('Hello World!'));

  it('refuses a request without a session', () =>
    me().expect(401, {
      statusCode: 401,
      code: 'unauthorized',
      message: 'Log in to continue.',
    }));

  it('signs up, needs a confirmed email, then logs in and out', async () => {
    const input = { email: 'ana@example.com', password: PASSWORD };
    expect(
      (
        await call('/sign-up/email', {
          ...input,
          name: 'Ana',
          callbackURL: '/onboarding',
        })
      ).status,
    ).toBe(200);
    expect((await call('/sign-in/email', input)).status).toBe(403);

    const verified = await call(link());
    expect(verified.headers.get('location')).toBe('/onboarding');
    await me('', verified.cookies).expect(200);

    const { cookies } = await call('/sign-in/email', input);
    const { body } = await me('', cookies).expect(200);
    expect(body).toMatchObject({
      name: 'Ana',
      email: 'ana@example.com',
      emailVerified: true,
      twoFactorEnabled: false,
    });

    expect((await call('/sign-out', {}, cookies)).status).toBe(200);
    await me('', cookies).expect(401);
  });

  it('resets the password and ends the old sessions', async () => {
    const { cookie } = await register('reset@example.com');
    await call('/request-password-reset', {
      email: 'reset@example.com',
      redirectTo: '/reset-password',
    });
    const opened = await call(link());
    const token = new URL(
      opened.headers.get('location')!,
      ORIGIN,
    ).searchParams.get('token');
    expect(
      (
        await call('/reset-password', {
          token,
          newPassword: 'another long one',
        })
      ).status,
    ).toBe(200);
    await me('', cookie).expect(401);
    expect(
      (
        await call('/sign-in/email', {
          email: 'reset@example.com',
          password: 'another long one',
        })
      ).status,
    ).toBe(200);
  });

  it('logs in by emailed link once, and emails nothing to an unknown address', async () => {
    await register('link@example.com');
    emails.length = 0;
    await call('/sign-in/magic-link', { email: 'nobody@example.com' });
    expect(emails).toHaveLength(0);

    await call('/sign-in/magic-link', {
      email: 'link@example.com',
      callbackURL: '/select-organization',
    });
    const url = link();
    await me('', (await call(url)).cookies).expect(200);
    expect((await call(url)).cookies).not.toContain('session_token');
  });

  /** Turns on two-factor login. Gives the secret and the new session. */
  async function secondFactor(cookie: string) {
    const enabled = await call(
      '/two-factor/enable',
      { password: PASSWORD },
      cookie,
    );
    const secret = new URL(JSON.parse(enabled.text).totpURI).searchParams.get(
      'secret',
    )!;
    const confirmed = await call(
      '/two-factor/verify-totp',
      { code: totp(secret) },
      cookie,
    );
    expect(confirmed.status).toBe(200);
    return { secret, cookie: confirmed.cookies };
  }

  it('asks for the second factor, and sends no login link around it', async () => {
    const email = 'two@example.com';
    const { secret } = await secondFactor((await register(email)).cookie);

    const signIn = await call('/sign-in/email', { email, password: PASSWORD });
    expect(JSON.parse(signIn.text)).toMatchObject({ twoFactorRedirect: true });
    await me('', signIn.cookies).expect(401);
    const done = await call(
      '/two-factor/verify-totp',
      { code: totp(secret) },
      signIn.cookies,
    );
    await me('', done.cookies).expect(200);

    await call('/sign-in/magic-link', { email });
    expect(emails.at(-1)!.text).not.toContain('token=');
  });

  it('limits password guesses', async () => {
    const guess = { email: 'ana@example.com', password: 'wrong password' };
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++)
      statuses.push((await call('/sign-in/email', guess)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  it('lists only my active companies, and counts only tickets I may see', async () => {
    const staff = await register('staff@example.com');
    const customer = await register('customer@example.com');
    await db.batch(
      [
        `insert into organizations (id, name, slug) values ('A', 'Acme', 'acme'), ('B', 'Beta', 'beta')`,
        `insert into memberships (organization_id, user_id, role, is_active) values
          ('A', '${staff.id}', 'agent', 1), ('B', '${staff.id}', 'agent', 0),
          ('A', '${customer.id}', 'customer', 1), ('B', '${customer.id}', 'customer', 1)`,
        `insert into contacts (id, organization_id, user_id, email) values
          ('ca', 'A', '${customer.id}', 'customer@example.com'), ('cb', 'B', '${customer.id}', 'customer@example.com'),
          ('other', 'A', null, 'other@example.com')`,
        `insert into tickets (id, organization_id, number, subject, requester_id, status) values
          ('1', 'A', 1, 's', 'ca', 'open'), ('2', 'A', 2, 's', 'other', 'new'), ('3', 'A', 3, 's', 'ca', 'closed')`,
      ].map((sql) => db.prepare(sql)),
    );
    await me('/organizations', staff.cookie).expect(200, [
      { slug: 'acme', name: 'Acme', role: 'agent', openTickets: 2 },
    ]);
    await me('/organizations', customer.cookie).expect(200, [
      { slug: 'acme', name: 'Acme', role: 'customer', openTickets: 1 },
      { slug: 'beta', name: 'Beta', role: 'customer', openTickets: 0 },
    ]);
  });

  // ---------------------------------------------------------------- companies

  type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
  /** One API request as one person, then the background emails. */
  async function api(
    who: { cookie: string } | null,
    method: Method,
    path: string,
    status: number,
    body?: object,
  ) {
    const res = await request(app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('Cookie', who?.cookie ?? '')
      .send(body);
    // The body says why, which a bare status does not.
    expect({ path, status: res.status, body: res.body }).toMatchObject({
      status,
    });
    await Promise.all(pending);
    pending = [];
    return res.body;
  }
  const hours = Array.from({ length: 7 }, (_, day) => ({
    day,
    isOpen: true,
    opensAt: '00:00',
    closesAt: '23:59',
  }));
  /** A new company with its owner and one customer. */
  async function company(slug: string) {
    const owner = await register(`owner@${slug}.example.com`);
    const customer = await register(`customer@${slug}.example.com`);
    await api(owner, 'post', '/organizations', 201, {
      name: slug,
      slug,
      timezone: 'Asia/Manila',
      supportEmail: `help@${slug}.example.com`,
      businessHours: hours,
      invites: [],
    });
    await api(customer, 'post', `/orgs/${slug}/public/join`, 201);
    return { owner, customer, base: `/orgs/${slug}` };
  }
  /** The trial leaves out the API and webhooks. */
  const upgrade = (slug: string) =>
    db
      .prepare(`update organizations set plan = 'business' where slug = ?`)
      .bind(slug)
      .run();
  const ticket = {
    subject: 'Printer on fire',
    description: 'Please help',
    attachmentIds: [],
  };

  it('invites by email: only that person can accept, once', async () => {
    const { owner, base } = await company('inviting');
    const input = { email: 'agent@inviting.example.com', role: 'agent' };
    await api(owner, 'post', `${base}/invitations`, 201, input);
    const path = `/invitations/${new URL(link()).pathname.split('/').at(-1)}`;
    await api(owner, 'post', `${base}/invitations`, 409, input);
    expect(await api(null, 'get', path, 200)).toMatchObject(input);

    await api(owner, 'post', `${path}/accept`, 403);
    const agent = await register(input.email);
    expect(await api(agent, 'post', `${path}/accept`, 201)).toEqual({
      slug: 'inviting',
    });
    await api(agent, 'post', `${path}/accept`, 404);
    expect(await api(agent, 'get', base, 200)).toMatchObject({ role: 'agent' });

    // An agent works on tickets but does not manage the company.
    await api(agent, 'get', `${base}/tickets`, 200);
    await api(agent, 'post', `${base}/teams`, 403, {});
    await api(agent, 'get', `${base}/api-keys`, 403);
    await api(agent, 'get', `${base}/billing`, 403);
    await api(owner, 'patch', `${base}/members/${owner.id}`, 403, {
      isActive: false,
    });
    await api(owner, 'patch', `${base}/members/${agent.id}`, 200, {
      isActive: false,
    });
    await api(agent, 'get', base, 404);
  });

  it('keeps an address unique', async () => {
    const { owner } = await company('unique');
    await api(owner, 'post', '/organizations', 409, {
      name: 'Other',
      slug: 'unique',
      timezone: 'Asia/Manila',
      supportEmail: 'help@example.com',
      businessHours: hours,
      invites: [],
    });
  });

  it('runs a ticket from the request to the rating, and hides internal notes', async () => {
    const { owner, customer, base } = await company('flow');
    const upload = await request(app.getHttpServer())
      .post(`/api/v1${base}/attachments`)
      .set('Cookie', customer.cookie)
      .attach('file', Buffer.from('<svg/>'), {
        filename: 'larawan ñ.svg',
        contentType: 'image/svg+xml',
      })
      .expect(201);
    const { number } = await api(customer, 'post', `${base}/tickets`, 201, {
      ...ticket,
      attachmentIds: [upload.body.id],
      // Requesters cannot choose these.
      priority: 'urgent',
      assigneeId: owner.id,
    });
    const path = `${base}/tickets/${number}`;
    expect(emails.map((e) => e.to)).toContain('customer@flow.example.com');
    const created = await api(owner, 'get', path, 200);
    expect(created).toMatchObject({ priority: 'normal', assignee: null });
    expect(created.firstResponseDueAt).toBeGreaterThan(created.createdAt);
    expect(created.messages[0].attachments[0].fileName).toBe('larawan ñ.svg');

    // A file that could run scripts is only ever downloaded.
    const file = await request(app.getHttpServer())
      .get(upload.body.url)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(file.headers['content-disposition']).toMatch(/^attachment/);
    await api(null, 'get', upload.body.url.replace('/api/v1', ''), 404);

    const say = (body: string, isInternal: boolean) => ({
      body,
      isInternal,
      attachmentIds: [],
    });
    await api(owner, 'post', `${path}/messages`, 201, say('Secret', true));
    await api(customer, 'post', `${path}/messages`, 403, say('x', true));
    await api(owner, 'post', `${path}/messages`, 201, say('On it', false));
    const seen = await api(customer, 'get', path, 200);
    expect(seen.status).toBe('open');
    expect(seen.messages.map((m: { body: string }) => m.body)).toEqual([
      'Please help',
      'On it',
    ]);
    expect(
      await api(customer, 'get', `${base}/notifications`, 200),
    ).toMatchObject({ unread: 1 });

    await api(customer, 'patch', path, 403, { status: 'resolved' });
    await api(customer, 'post', `${path}/rating`, 409, {
      score: 5,
      comment: '',
    });
    await api(owner, 'patch', path, 200, { status: 'resolved' });
    await api(customer, 'post', `${path}/rating`, 201, {
      score: 5,
      comment: 'Salamat',
    });

    expect(
      await api(owner, 'get', `${base}/reports/dashboard`, 200),
    ).toMatchObject({
      open: 0,
      unassigned: 0,
      sla: { onTrack: 0, atRisk: 0, breached: 0 },
    });
    const { perDay, ...report } = await api(
      owner,
      'get',
      `${base}/reports/summary`,
      200,
    );
    expect(perDay).toHaveLength(30);
    expect(perDay.at(-1)).toMatchObject({ created: 1, resolved: 1 });
    expect(report).toMatchObject({
      created: 1,
      resolved: 1,
      slaCompliance: 100,
      csat: { average: 5, responses: 1 },
      byCategory: [{ name: 'No category', count: 1 }],
    });
  });

  it('never lets one company reach another', async () => {
    const mine = await company('mine');
    const theirs = await company('theirs');
    const { number } = await api(
      theirs.customer,
      'post',
      `${theirs.base}/tickets`,
      201,
      ticket,
    );
    const team = await api(theirs.owner, 'post', `${theirs.base}/teams`, 201, {
      name: 'Support',
      description: '',
      memberIds: [theirs.owner.id],
    });

    for (const path of [
      '',
      '/tickets',
      `/tickets/${number}`,
      '/members',
      '/teams',
      '/contacts',
      '/categories',
      '/billing',
      '/audit-logs',
      '/notifications',
      '/reports/dashboard',
      '/api-keys',
    ])
      await api(mine.owner, 'get', theirs.base + path, 404);

    // Their ids do not work through my own company either.
    await api(mine.owner, 'patch', `${mine.base}/teams/${team.id}`, 404, {
      name: 'Taken',
    });
    await api(mine.owner, 'delete', `${mine.base}/teams/${team.id}`, 404);
    await api(mine.owner, 'post', `${mine.base}/categories`, 400, {
      name: 'Hardware',
      teamId: team.id,
    });
    await api(mine.owner, 'post', `${mine.base}/teams`, 400, {
      name: 'Spies',
      description: '',
      memberIds: [theirs.owner.id],
    });
    const own = await api(
      mine.customer,
      'post',
      `${mine.base}/tickets`,
      201,
      ticket,
    );
    const path = `${mine.base}/tickets/${own.number}`;
    await api(mine.owner, 'patch', path, 404, { teamId: team.id });
    await api(mine.owner, 'patch', path, 404, { assigneeId: theirs.owner.id });
    // Nor does another customer of the same company see a ticket.
    const other = await register('second@mine.example.com');
    await api(other, 'post', `${mine.base}/public/join`, 201);
    await api(other, 'get', path, 404);
    expect(
      (await api(other, 'get', `${mine.base}/tickets`, 200)).items,
    ).toEqual([]);
    await api(mine.owner, 'get', '/platform/organizations', 403);
  });

  it('adds, changes and removes an item in every list', async () => {
    const { owner, customer, base } = await company('lists');
    await upgrade('lists');
    const items: Record<string, Record<string, unknown>> = {
      views: { name: 'Urgent', filters: { priority: 'urgent' } },
      contacts: {
        name: 'Ben',
        email: 'ben@example.com',
        phone: '',
        companyId: null,
      },
      'client-companies': { name: 'Client', domain: 'client.example' },
      teams: { name: 'Support', description: '', memberIds: [owner.id] },
      categories: { name: 'Hardware', teamId: null },
      tags: { name: 'vip' },
      'custom-fields': {
        label: 'Asset',
        type: 'select',
        options: ['Laptop'],
        required: false,
      },
      'canned-replies': {
        name: 'Hi',
        body: 'Hello',
        setStatus: 'pending',
        setPriority: null,
      },
      holidays: { name: 'Rizal Day', date: '2026-12-30' },
      'automation-rules': {
        name: 'Fire',
        isActive: true,
        conditions: [{ field: 'subject', operator: 'contains', value: 'fire' }],
        actions: [{ type: 'set_priority', value: 'urgent' }],
      },
      webhooks: {
        url: 'https://example.com/hook',
        events: ['ticket.created'],
        isActive: false,
      },
      articles: {
        slug: 'reset',
        title: 'Reset',
        body: 'How to',
        categoryId: null,
        status: 'published',
        visibility: 'internal',
      },
      'article-categories': { name: 'Guides' },
    };
    for (const [name, item] of Object.entries(items)) {
      const path = `${base}/${name}`;
      const { id, ...saved } = await api(owner, 'post', path, 201, item);
      expect(saved).toMatchObject(item);
      await api(owner, 'post', path, 400, {});
      await api(customer, 'post', path, 403, item);
      expect(await api(owner, 'patch', `${path}/${id}`, 200, {})).toMatchObject(
        item,
      );
      const field = 'name' in item ? 'name' : Object.keys(item)[0];
      const value = name === 'webhooks' ? 'https://example.com/b' : 'changed';
      expect(
        await api(owner, 'patch', `${path}/${id}`, 200, { [field]: value }),
      ).toMatchObject({ ...item, [field]: value });
      if (name === 'articles') {
        await api(customer, 'get', `${base}/public/articles/changed`, 404);
        expect(
          await api(owner, 'get', `${base}/public/articles?q=reset`, 200),
        ).toHaveLength(1);
      }
      await api(owner, 'delete', `${path}/${id}`, 200);
      await api(owner, 'delete', `${path}/${id}`, 404);
    }
    await api(owner, 'get', `${base}/unknown`, 404);
    await api(owner, 'post', `${base}/webhooks`, 400, {
      ...items.webhooks,
      url: 'http://example.com',
    });
  });

  it('saves settings, and lets an API key work until it is revoked', async () => {
    const { owner, base } = await company('settings');
    await api(owner, 'post', `${base}/api-keys`, 403, { name: 'Script' });
    await upgrade('settings');
    for (const [path, change] of [
      ['sla-policy', { warnAtPercent: 50 }],
      ['automation-settings', { assignment: 'round_robin' }],
      ['email-settings', { signature: 'Salamat po' }],
    ] as const) {
      const old = await api(owner, 'get', `${base}/${path}`, 200);
      await api(owner, 'put', `${base}/${path}`, 200, { ...old, ...change });
      expect(await api(owner, 'get', `${base}/${path}`, 200)).toEqual({
        ...old,
        ...change,
      });
    }
    await api(owner, 'patch', base, 200, { color: '#112233' });
    await api(owner, 'patch', base, 400, { logoUrl: 'https://evil.example/x' });
    expect(await api(owner, 'get', base, 200)).toMatchObject({
      color: '#112233',
    });

    const key = await api(owner, 'post', `${base}/api-keys`, 201, {
      name: 'Script',
    });
    const withKey = (path: string) =>
      request(app.getHttpServer())
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${key.secret}`)
        .send({ ...ticket, requesterEmail: 'new@example.com' });
    const { body } = await withKey(`${base}/tickets`).expect(201);
    expect(body).toMatchObject({
      channel: 'agent',
      requester: { email: 'new@example.com' },
      // Round robin is on.
      assignee: { id: owner.id },
    });
    await withKey('/organizations').expect(403);
    expect(
      JSON.stringify(await api(owner, 'get', `${base}/api-keys`, 200)),
    ).not.toContain(key.secret);
    await api(owner, 'delete', `${base}/api-keys/${key.id}`, 200);
    await withKey(`${base}/tickets`).expect(401);
    const log = await api(owner, 'get', `${base}/audit-logs`, 200);
    expect(log.items.map((l: { action: string }) => l.action)).toContain(
      'Revoked an API key',
    );
  });

  it('starts a plan only for a signed PayMongo event, and counts it once', async () => {
    const { owner, base } = await company('paying');
    const { id } = await api(owner, 'get', base, 200);
    const raw = JSON.stringify({
      data: {
        id: 'evt_1',
        attributes: {
          type: 'checkout_session.payment.paid',
          data: {
            attributes: {
              metadata: { organizationId: id, plan: 'pro' },
              payments: [
                {
                  id: 'pay_1',
                  attributes: {
                    amount: 99900,
                    status: 'paid',
                    source: { type: 'gcash' },
                  },
                },
              ],
            },
          },
        },
      },
    });
    const send = (secret: string) =>
      request(app.getHttpServer())
        .post('/api/v1/webhooks/paymongo')
        .set('Content-Type', 'application/json')
        .set(
          'Paymongo-Signature',
          `t=1,te=${createHmac('sha256', secret).update(`1.${raw}`).digest('hex')},li=`,
        )
        .send(raw);
    await send('wrong').expect(401);
    expect(await api(owner, 'get', `${base}/billing`, 200)).toMatchObject({
      status: 'trialing',
    });
    await send('whsk_test').expect(200);
    const billing = await api(owner, 'get', `${base}/billing`, 200);
    expect(billing).toMatchObject({
      status: 'active',
      plan: 'pro',
      paymentMethod: { type: 'gcash', label: 'GCash' },
      invoices: [{ id: 'pay_1', amount: 99900 }],
    });
    await send('whsk_test').expect(200);
    expect(await api(owner, 'get', `${base}/billing`, 200)).toEqual(billing);
  });

  it('warns about deadlines once, closes old resolved tickets, and suspends an ended trial', async () => {
    const { owner, customer, base } = await company('timed');
    const jobs = app.get(JobsService);
    const run = async () => {
      await jobs.run();
      await Promise.all(pending);
      pending = [];
    };
    const late = await api(customer, 'post', `${base}/tickets`, 201, ticket);
    const done = await api(customer, 'post', `${base}/tickets`, 201, ticket);
    await api(owner, 'patch', `${base}/tickets/${done.number}`, 200, {
      status: 'open',
    });
    await api(owner, 'patch', `${base}/tickets/${done.number}`, 200, {
      status: 'resolved',
    });
    await api(owner, 'post', `${base}/notifications/read`, 201, {});
    await db.batch([
      db
        .prepare('update tickets set first_response_due_at = 1 where id = ?')
        .bind(late.id),
      db
        .prepare('update tickets set resolved_at = 1 where id = ?')
        .bind(done.id),
    ]);
    await run();
    await run();
    const { items, unread } = await api(
      owner,
      'get',
      `${base}/notifications`,
      200,
    );
    expect(unread).toBe(1);
    expect(items.map((n: { text: string }) => n.text)).toContain(
      'Deadline missed: Printer on fire',
    );
    expect(
      await api(owner, 'get', `${base}/tickets/${done.number}`, 200),
    ).toMatchObject({ status: 'closed' });

    await db
      .prepare(`update organizations set ends_at = 1 where slug = 'timed'`)
      .run();
    await run();
    await api(owner, 'patch', base, 403, { name: 'New' });
    await api(owner, 'get', `${base}/tickets`, 200);
    await api(customer, 'post', `${base}/tickets`, 201, ticket);

    await db
      .prepare('insert into platform_admins (user_id) values (?)')
      .bind(owner.id)
      .run();
    const { id } = await api(owner, 'get', base, 200);
    expect(await api(owner, 'get', '/platform/summary', 403)).toMatchObject({
      code: 'two_factor_required',
    });
    const admin = await secondFactor(owner.cookie);
    await api(admin, 'patch', `/platform/organizations/${id}`, 200, {
      suspended: false,
    });
    await run();
    await api(admin, 'patch', base, 200, { name: 'New' });
    for (const page of ['summary', 'organizations', 'invoices', 'audit-logs'])
      await api(admin, 'get', `/platform/${page}`, 200);
  });

  // ---------------------------------------------------------------- email in

  /** Hands an email to the app the way Cloudflare Email Routing does. Returns the refusal, if any. */
  async function arrive(
    from: string,
    to: string,
    lines: string[],
    headers: Record<string, string> = {},
  ) {
    let refused: string | null = null;
    const all = { From: from, To: to, ...headers };
    const raw = [
      ...Object.entries(all).map(([k, v]) => `${k}: ${v}`),
      ...lines,
    ].join('\r\n');
    await app.get(InboundService).receive({
      from: 'forwarder@example.org',
      to,
      headers: new Headers(all),
      raw: new Response(raw).body!,
      setReject: (reason) => (refused = reason),
    });
    await Promise.all(pending);
    pending = [];
    return refused;
  }

  it('turns an email into a ticket, and a reply into a message', async () => {
    const { owner, base } = await company('mailed');
    const to = 'mailed@example.com';
    const settings = `${base}/email-settings`;
    expect(await api(owner, 'get', settings, 200)).toMatchObject({
      inboundAddress: to,
      forwardingVerified: false,
    });

    const first = [
      'Subject: No  internet',
      'Message-ID: <one@x>',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/html',
      '',
      '<p>It is down<br>since noon</p><script>alert(1)</script>',
      '--b',
      'Content-Type: text/plain',
      'Content-Disposition: attachment; filename="log.txt"',
      '',
      'line',
      '--b',
      'Content-Type: application/x-msdownload',
      'Content-Disposition: attachment; filename="bad.exe"',
      '',
      'MZ',
      '--b--',
    ];
    const ben = 'Ben <Ben@Client.example>';
    expect(await arrive(ben, to, first)).toBeNull();
    // The same email again, as when the first try timed out.
    expect(await arrive(ben, to, first)).toBeNull();
    const { items } = await api(owner, 'get', `${base}/tickets`, 200);
    expect(items).toMatchObject([
      {
        subject: 'No internet',
        channel: 'email',
        requester: { name: 'Ben', email: 'ben@client.example' },
      },
    ]);
    const path = `${base}/tickets/${items[0].number}`;
    const opened = await api(owner, 'get', path, 200);
    expect(opened.messages).toMatchObject([
      {
        body: expect.stringMatching(
          /^It is down\nsince noon\n\n\[Files left out.*bad\.exe\]$/,
        ),
        attachments: [{ fileName: 'log.txt' }],
      },
    ]);
    const received = emails.find((e) => e.to === 'ben@client.example')!;
    expect(received.headers).toEqual({ 'Auto-Submitted': 'auto-generated' });
    const reply = received.replyTo!;
    expect(reply).toMatch(/^reply\+[0-9a-f]{32}@example\.com$/);
    expect(await api(owner, 'get', settings, 200)).toMatchObject({
      forwardingVerified: true,
    });

    const answer = [
      'Subject: Re: No internet',
      '',
      'It works now.',
      '',
      'On Mon, 28 Dec 2026, mailed <no-reply@example.com> wrote:',
      '',
      '> We got your message',
    ];
    expect(await arrive('eve@client.example', reply, answer)).toMatch(/Only/);
    expect(
      await arrive(ben, `reply+${'0'.repeat(32)}@example.com`, answer),
    ).toMatch(/not exist/);
    expect(await arrive(ben, 'nobody@example.com', answer)).toMatch(
      /not exist/,
    );
    await arrive(ben, reply, answer, { 'Auto-Submitted': 'auto-replied' });
    expect((await api(owner, 'get', path, 200)).messages).toHaveLength(1);
    expect(await arrive(ben, reply, answer)).toBeNull();
    const { messages } = await api(owner, 'get', path, 200);
    expect(messages.map((m: { body: string }) => m.body).at(-1)).toBe(
      'It works now.',
    );

    await api(owner, 'patch', path, 200, { status: 'open' });
    await api(owner, 'patch', path, 200, { status: 'resolved' });
    await db
      .prepare(`update tickets set status = 'closed' where id = ?`)
      .bind(items[0].id)
      .run();
    expect(await arrive(ben, reply, answer)).toBeNull();
    const after = await api(owner, 'get', path, 200);
    expect(after.messages).toHaveLength(2);
    expect(after.linked).toMatchObject([{ subject: 'Re: No internet' }]);
  });

  it('refuses a person who sends too many emails', async () => {
    await company('flooded');
    const send = () =>
      arrive('spam@example.net', 'flooded@example.com', ['', 'Buy']);
    for (let i = 0; i < 30; i++) expect(await send()).toBeNull();
    expect(await send()).toMatch(/Too many/);
  });

  // ---------------------------------------------------------------- data of people and companies

  it('gives people their data and deletes their account, but not while they own a company', async () => {
    const { owner, customer, base } = await company('people');
    const { number } = await api(
      customer,
      'post',
      `${base}/tickets`,
      201,
      ticket,
    );
    await api(owner, 'post', `${base}/tickets/${number}/messages`, 201, {
      body: 'Difficult customer',
      isInternal: true,
      attachmentIds: [],
    });
    const mine = await api(customer, 'get', '/me/export', 200);
    expect(mine).toMatchObject({
      account: { email: 'customer@people.example.com' },
      tickets: [{ number }],
      conversations: [{ number, isMine: 1 }],
    });
    expect(JSON.stringify(mine)).not.toContain('Difficult');

    const remove = (cookie: string, password = PASSWORD) =>
      call('/delete-user', { password }, cookie);
    expect((await remove(owner.cookie)).status).toBe(409);
    expect((await remove(customer.cookie, 'wrong password')).status).toBe(400);
    expect((await remove(customer.cookie)).status).toBe(200);
    await me('', customer.cookie).expect(401);
    // The company keeps its ticket.
    await api(owner, 'get', `${base}/tickets/${number}`, 200);
  });

  it('exports a company without its secrets, then deletes it with its files', async () => {
    const { owner, customer, base } = await company('leaving');
    await upgrade('leaving');
    const { secret } = await api(owner, 'post', `${base}/api-keys`, 201, {
      name: 'k',
    });
    await api(customer, 'post', `${base}/tickets`, 201, ticket);
    const { body: file } = await request(app.getHttpServer())
      .post(`/api/v1${base}/attachments`)
      .set('Cookie', owner.cookie)
      .attach('file', Buffer.from('x'), 'a.txt')
      .expect(201);
    const { id } = await api(owner, 'get', base, 200);

    await api(customer, 'get', `${base}/export`, 403);
    const data = await api(owner, 'get', `${base}/export`, 200);
    expect(data).toMatchObject({
      members: [{}, {}],
      tickets: [{ subject: ticket.subject }],
      attachments: [{ file_name: 'a.txt', url: file.url }],
      api_keys: [{ name: 'k' }],
    });
    expect(JSON.stringify(data)).not.toMatch(
      new RegExp(`reply_token|_hash|${secret}`),
    );

    await api(customer, 'delete', base, 403, { slug: 'leaving' });
    await api(owner, 'delete', base, 400, { slug: 'other' });
    expect(await env.FILES.head(`${id}/${file.id}`)).not.toBeNull();
    await api(owner, 'delete', base, 200, { slug: 'leaving' });
    await api(owner, 'get', base, 404);
    expect(await env.FILES.head(`${id}/${file.id}`)).toBeNull();
    for (const table of ['tickets', 'contacts', 'memberships', 'attachments'])
      expect(
        await db
          .prepare(
            `select count(*) as n from ${table} where organization_id = ?`,
          )
          .bind(id)
          .first('n'),
      ).toBe(0);
  });

  it('deletes a cancelled company on the promised date, not before', async () => {
    const { owner, base } = await company('cancelled');
    await api(owner, 'post', `${base}/billing/cancel`, 201);
    const jobs = app.get(JobsService);
    await jobs.run();
    await api(owner, 'get', base, 200);
    await db
      .prepare(`update organizations set ends_at = 1 where slug = 'cancelled'`)
      .run();
    await jobs.run();
    await api(owner, 'get', base, 404);
    expect(emails.at(-1)).toMatchObject({
      to: 'owner@cancelled.example.com',
      subject: 'cancelled was deleted from SISTEAM',
    });
  });

  it('asks for Turnstile on login once it has a secret', async () => {
    const guarded = createAuth(
      { ...env, TURNSTILE_SECRET_KEY: 'secret' },
      () => {},
    );
    const res = await guarded.handler(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email: 'ana@example.com', password: PASSWORD }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'MISSING_RESPONSE' });
  });

  it('connects a custom domain and sends its visitors to the portal', async () => {
    const { owner, base } = await company('branded');
    const other = await company('copycat');
    const path = `${base}/custom-domain`;
    const domain = 'support.branded.example.net';
    await api(owner, 'put', path, 403, { domain });
    await upgrade('branded');
    await upgrade('copycat');

    const real = globalThis.fetch;
    const calls: string[] = [];
    const spy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith('https://api.cloudflare.com/'))
          return real(input, init);
        calls.push(`${init?.method} ${url.split('/zones/')[1]}`);
        return Response.json({
          result: { id: 'h1', status: 'active', ssl: { status: 'active' } },
        });
      });
    try {
      for (const bad of ['localhost', 'https://a.com', 'mail.example.com'])
        await api(owner, 'put', path, 400, { domain: bad });
      await api(owner, 'put', path, 200, { domain });
      await api(owner, 'put', path, 409, { domain: 'two.example.net' });
      await api(other.owner, 'put', `${other.base}/custom-domain`, 409, {
        domain,
      });
      expect(await api(owner, 'get', path, 200)).toEqual({
        isAvailable: true,
        domain,
        target: 'localhost',
        isActive: true,
      });
      expect(await portalRedirect(env, domain)).toBe(
        `${ORIGIN}/portal/branded`,
      );
      expect(await portalRedirect(env, 'else.example.net')).toBeNull();
      await api(owner, 'delete', path, 200);
      expect(await portalRedirect(env, domain)).toBeNull();
      expect(calls).toEqual([
        'POST zone/custom_hostnames',
        'GET zone/custom_hostnames/h1',
        'DELETE zone/custom_hostnames/h1',
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

/** The 6 digits an authenticator app shows now (RFC 6238). */
function totp(secret: string) {
  const bits = secret
    .split('')
    .map((c) =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
        .indexOf(c)
        .toString(2)
        .padStart(5, '0'),
    )
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac.at(-1)! & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(
    6,
    '0',
  );
}

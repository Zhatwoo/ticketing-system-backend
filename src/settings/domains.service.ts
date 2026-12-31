import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { fail } from '../errors';
import { mailDomain } from '../notifications/outbox';

type Saved = { domain: string | null; hostnameId: string | null };
type Hostname = { id: string; status: string; ssl?: { status?: string } };

const webHost = (env: Env) => new URL(env.WEB_ORIGIN).hostname;
const overlaps = (a: string, b: string) =>
  a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/**
 * Where a visitor of a company's own domain goes. A redirect, because an account can be in several companies: if
 * people logged in on the company's domain, its owner could point that domain elsewhere and collect their sessions.
 */
export async function portalRedirect(env: Env, hostname: string) {
  if (hostname === webHost(env)) return null;
  const org = await env.DB.prepare(
    `select o.slug from organizations o join plans p on p.id = o.plan
    where o.custom_domain = ? and exists (select 1 from json_each(p.features) where value = 'custom_domain')`,
  )
    .bind(hostname)
    .first<{ slug: string }>();
  return org && `${env.WEB_ORIGIN}/portal/${org.slug}`;
}

/** Companies' own domains, through Cloudflare for SaaS custom hostnames. */
@Injectable()
export class DomainsService {
  private readonly log = new Logger(DomainsService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
  ) {}

  private get isConnected() {
    return Boolean(
      this.env.CLOUDFLARE_API_TOKEN && this.env.CLOUDFLARE_ZONE_ID,
    );
  }

  /** Null when Cloudflare does not know the hostname. */
  private async cloudflare(
    method: 'GET' | 'POST' | 'DELETE',
    path = '',
    body?: object,
  ) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${this.env.CLOUDFLARE_ZONE_ID}/custom_hostnames${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${this.env.CLOUDFLARE_API_TOKEN}`,
          'content-type': 'application/json',
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.status === 404 && path) return null;
    if (!res.ok) {
      this.log.error(`Cloudflare ${res.status}: ${await res.text()}`);
      return fail(
        502,
        'domain_failed',
        'Cloudflare did not accept this. Check the domain and try again.',
      );
    }
    return ((await res.json()) as { result: Hostname }).result;
  }

  private async saved(organizationId: string) {
    return (await this.db.first<Saved>(
      'select custom_domain as domain, custom_domain_id as hostnameId from organizations where id = ?',
      organizationId,
    ))!;
  }

  async get(organizationId: string) {
    const { domain, hostnameId } = await this.saved(organizationId);
    const hostname =
      hostnameId && this.isConnected
        ? await this.cloudflare('GET', `/${hostnameId}`)
        : null;
    return {
      isAvailable: this.isConnected,
      domain,
      /** What the domain's CNAME record has to point to. */
      target: webHost(this.env),
      isActive:
        hostname?.status === 'active' && hostname.ssl?.status === 'active',
    };
  }

  async connect(organizationId: string, domain: string) {
    if (!this.isConnected)
      fail(
        503,
        'domains_off',
        'Custom domains are not set up on this server yet.',
      );
    // Taking over our own pages or email address must not be possible.
    if (
      overlaps(domain, webHost(this.env)) ||
      overlaps(domain, mailDomain(this.env).toLowerCase())
    )
      fail(400, 'invalid_input', 'Use a domain that your company owns.');
    const taken = () =>
      fail(409, 'domain_taken', 'Another company already uses this domain.');
    // Saved first, so two companies cannot both ask Cloudflare for it.
    const { meta } = await this.db
      .sql(
        'update or ignore organizations set custom_domain = ? where id = ? and custom_domain is null',
        domain,
        organizationId,
      )
      .run();
    if (!meta.changes) {
      if ((await this.saved(organizationId)).domain)
        fail(409, 'domain_set', 'Remove the current domain first.');
      taken();
    }
    try {
      const hostname = await this.cloudflare('POST', '', {
        hostname: domain,
        ssl: { method: 'http', type: 'dv' },
      });
      await this.db
        .sql(
          'update organizations set custom_domain_id = ? where id = ?',
          hostname!.id,
          organizationId,
        )
        .run();
    } catch (error) {
      await this.clear(organizationId);
      throw error;
    }
  }

  async release(organizationId: string) {
    const { hostnameId } = await this.saved(organizationId);
    if (hostnameId && this.isConnected)
      await this.cloudflare('DELETE', `/${hostnameId}`);
    await this.clear(organizationId);
  }

  private clear(organizationId: string) {
    return this.db
      .sql(
        'update organizations set custom_domain = null, custom_domain_id = null where id = ?',
        organizationId,
      )
      .run();
  }
}

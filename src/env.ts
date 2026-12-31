/** Bindings from wrangler.jsonc and values from .env or `wrangler secret put`. */
export interface Env {
  DB: D1Database;
  /** Private: files are only served through the API, which checks who asks. */
  FILES: R2Bucket;
  /** Missing in tests, where nobody listens. */
  ROOMS?: DurableObjectNamespace;
  /** Used only when there is no Resend or Mailjet key. */
  EMAIL: SendEmail;
  RESEND_API_KEY?: string;
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;
  EMAIL_FROM: string;
  WEB_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
  /** Empty until PayMongo is connected. */
  PAYMONGO_SECRET_KEY?: string;
  PAYMONGO_WEBHOOK_SECRET?: string;
  /** Without it, login and register have only the rate limit. */
  TURNSTILE_SECRET_KEY?: string;
  /** Both are needed for companies to use their own domain. */
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ZONE_ID?: string;
}

export const ENV = Symbol('ENV');

/** Work that goes on after the response, such as sending emails. */
export type Background = (work: Promise<unknown>) => void;
export const BACKGROUND = Symbol('BACKGROUND');

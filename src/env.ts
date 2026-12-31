/** Bindings from wrangler.jsonc and values from .env or `wrangler secret put`. */
export interface Env {
  DB: D1Database;
  /** Private: files are only served through the API, which checks who asks. */
  FILES: R2Bucket;
  /** Missing in tests, where nobody listens. */
  ROOMS?: DurableObjectNamespace;
  EMAIL: SendEmail;
  EMAIL_FROM: string;
  WEB_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
  /** Empty until PayMongo is connected. */
  PAYMONGO_SECRET_KEY?: string;
  PAYMONGO_WEBHOOK_SECRET?: string;
}

export const ENV = Symbol('ENV');

/** Work that goes on after the response, such as sending emails. */
export type Background = (work: Promise<unknown>) => void;
export const BACKGROUND = Symbol('BACKGROUND');

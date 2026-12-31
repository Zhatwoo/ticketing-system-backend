# ticketing-system-backend

NestJS REST API for the ticketing system **SISTEAM**, on Cloudflare Workers with a D1 database (`DB`), R2 file storage (`FILES`), Durable Objects real-time events (`ROOMS`), and scheduled cron jobs (`*/5`). Runs at `http://localhost:3001/api/v1`.

```bash
npm install
cp .env.example .env
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" >> .env
npm run db:migrate
npm run start:dev
```

`start:dev` runs `wrangler dev --port 3001 --test-scheduled` with a local D1 database on this computer; no Cloudflare account is needed. Without `RESEND_API_KEY`, outbound emails are not sent: the terminal shows the path to a text file created for each email, which contains the verification link or invitation URL.

Checks: `npm run build`, `npm test`, `npm run test:e2e`, `npm run lint`.

In the frontend (`ticketing-system/.env.local`):

```
NEXT_PUBLIC_API_URL=http://localhost:3001
```

## Cloudflare Setup & Deployment

1. **R2 Bucket**: Create an R2 bucket named `ticketing-files`:
   ```bash
   npx wrangler r2 bucket create ticketing-files
   ```
2. **Apply D1 Migrations Remotely**:
   ```bash
   npx wrangler login
   npx wrangler d1 migrations apply DB --remote
   ```
3. **Set Production Secrets**: Set production environment variables with Wrangler:
   ```bash
   npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret put WEB_ORIGIN           # e.g., https://yourdomain.com
   npx wrangler secret put EMAIL_FROM           # e.g., support@yourdomain.com, on a domain verified in Resend
   npx wrangler secret put RESEND_API_KEY       # Sends every email
   npx wrangler secret put MAILJET_API_KEY      # Instead of Resend (no domain needed): leave RESEND_API_KEY unset
   npx wrangler secret put MAILJET_SECRET_KEY
   npx wrangler secret put PAYMONGO_SECRET_KEY  # Optional: for real PayMongo payments
   npx wrangler secret put PAYMONGO_WEBHOOK_SECRET # Optional: for PayMongo webhook signature verification
   npx wrangler secret put TURNSTILE_SECRET_KEY # Optional: bot protection, see below
   ```
4. **Deploy Worker**:
   ```bash
   npm run deploy
   ```
5. **First Platform Admin**: Register the account in the web app and verify its email, then run:
   ```bash
   npx wrangler d1 execute DB --remote --command "insert into platform_admins select id from user where email='admin@example.com';"
   ```
   (For local development, use `--local` instead of `--remote`.) Turn on two-factor authentication under `/account`; `/platform` stays closed without it.
6. **PayMongo Webhook URL**: Configure your PayMongo Webhook to target:
   `https://<your-worker-domain>/api/v1/billing/webhooks/paymongo` for the event `checkout_session.payment.paid`.
7. **Same-Origin Route**: Route `<domain>/api/*` to this Worker so the Next.js frontend and NestJS API share the same origin, preserving HTTP-only session cookies.

8. **Inbound Email (required)**: In Cloudflare Email Routing for the domain in `EMAIL_FROM`, set the **catch-all** rule to send to this Worker. New tickets arrive at `<company-slug>@<that domain>`, and replies to ticket emails go to `reply+<token>@<that domain>`, so replies bounce without the rule.

### Turnstile (optional)

Set `TURNSTILE_SECRET_KEY` here and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in the web app (read at build time). Set both or neither: with only the secret, login and sign-up fail.

### Custom domains (optional)

1. Turn on Cloudflare for SaaS for your zone and set a fallback origin (a proxied, originless DNS record such as `AAAA 100::`).
2. Add the route `*/*` on the zone to this Worker, and give the web app its own more specific route (`yourdomain.com/*`) so that `*/*` does not take over its pages.
3. Set the secrets `CLOUDFLARE_API_TOKEN` (permission "SSL and Certificates: Edit") and `CLOUDFLARE_ZONE_ID`.

A company then points its domain to the web app's host with a CNAME record, and visitors are redirected to its portal.

# ticketing-system-backend

NestJS REST API for the ticketing system **SISTEAM**, on Cloudflare Workers with a D1 database (`DB`), R2 file storage (`FILES`), Durable Objects real-time events (`ROOMS`), and scheduled cron jobs (`*/5`). Runs at `http://localhost:3001/api/v1`.

```bash
npm install
cp .env.example .env
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" >> .env
npm run db:migrate
npm run start:dev
```

`start:dev` runs `wrangler dev --port 3001 --test-scheduled` with a local D1 database on this computer; no Cloudflare account is needed. Outbound emails are not sent over SMTP: the terminal shows the path to a text file created for each email, which contains the verification link or invitation URL.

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
2. **First Platform Admin**: Seed the first platform administrator in D1 so they can access `/platform` and configure subscription plan prices:
   ```bash
   npx wrangler d1 execute DB --remote --command "INSERT INTO platform_admins (id, email, created_at) VALUES ('pa_1', 'admin@example.com', UNIXEPOCH());"
   ```
   (For local development, use `--local` instead of `--remote`.)
3. **Deploy Worker**:
   ```bash
   npx wrangler login
   npm run deploy
   ```
4. **Apply D1 Migrations Remotely**:
   ```bash
   npx wrangler d1 migrations apply DB --remote
   ```
5. **Set Production Secrets**: Set production environment variables with Wrangler:
   ```bash
   npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret put WEB_ORIGIN           # e.g., https://yourdomain.com
   npx wrangler secret put EMAIL_FROM           # e.g., support@yourdomain.com
   npx wrangler secret put PAYMONGO_SECRET_KEY  # Optional: for real PayMongo payments
   npx wrangler secret put PAYMONGO_WEBHOOK_SECRET # Optional: for PayMongo webhook signature verification
   ```
6. **PayMongo Webhook URL**: Configure your PayMongo Webhook to target:
   `https://<your-worker-domain>/api/v1/billing/webhooks/paymongo` for the event `checkout_session.payment.paid`.
7. **Same-Origin Route**: Route `<domain>/api/*` to this Worker so the Next.js frontend and NestJS API share the same origin, preserving HTTP-only session cookies.

For inbound email, configure one catch-all rule in Cloudflare Email Routing that resolves the target organization slug from the email address.

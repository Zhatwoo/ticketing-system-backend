# ticketing-system-backend

NestJS REST API for the ticketing system. Runs at `http://localhost:3001/api/v1`.

```bash
npm install
cp .env.example .env
npm run start:dev
```

Checks: `npm run build`, `npm test`, `npm run test:e2e`, `npm run lint`.

In the frontend's `.env.local`:

```
NEXT_PUBLIC_API_URL=http://localhost:3001/api/v1
```

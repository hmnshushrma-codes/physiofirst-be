# PhysioFirst — Backend API

Cloudflare Worker + D1 (SQLite) + Resend for appointment scheduling.

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/slots?from=&to=` | Available slots (next 7 days) |
| `POST` | `/api/book` | Book an appointment |
| `GET` | `/api/appointments?email=` | Patient's appointments |
| `POST` | `/api/cancel` | Cancel an appointment |

## Setup

```bash
# 1. Create D1 database
npx wrangler d1 create physiofirst-db
# Copy database_id into wrangler.toml

# 2. Run schema migration
npx wrangler d1 execute physiofirst-db --file=./schema.sql

# 3. Set Resend API key
npx wrangler secret put RESEND_API_KEY

# 4. Update wrangler.toml with your doctor email, clinic name, frontend URL

# 5. Deploy
npx wrangler deploy
```

## Local Development

```bash
# Migrate local D1
npx wrangler d1 execute physiofirst-db --local --file=./schema.sql

# Run locally
npx wrangler dev
```

## Deploy

Push to `main` → GitHub Action deploys to Cloudflare.

**GitHub Secret needed:** `CLOUDFLARE_API_TOKEN`

## Slot Rules

- 9 AM – 6 PM, 1-hour slots
- Lunch break: 1 PM – 2 PM (skipped)
- Sundays: closed
- Past slots for today: hidden
- Timezone: IST (UTC+5:30)

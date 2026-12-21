# HitBox Backend — Getting Started

From zero to a running, authenticated API in ~10 minutes.

---

## 1. Prerequisites

- **Node.js ≥ 20**
- **pnpm 11** (`corepack enable` or `npm i -g pnpm`)
- A **Neon** PostgreSQL project (or any Postgres)
- A **Clerk** application (Dashboard → API Keys)

## 2. Install

```bash
pnpm install
```

## 3. Environment

Create `.env` at the **repo root** (it is git-ignored):

```dotenv
PORT=8080
NODE_ENV=development

# Neon: pooled URL for runtime queries
DATABASE_URL=postgresql://user:pass@ep-xxxx-pooler.region.aws.neon.tech/neondb?sslmode=require
# Neon: SAME url without "-pooler" — migrations need a direct connection
DIRECT_URL=postgresql://user:pass@ep-xxxx.region.aws.neon.tech/neondb?sslmode=require

# Clerk (Dashboard → API Keys)
CLERK_SECRET_KEY=sk_test_...
# Clerk (Dashboard → Webhooks → your endpoint → Signing Secret)
CLERK_WEBHOOK_SIGNING_SECRET=whsec_...
# optional, comma-separated frontend origins for azp validation
# CLERK_AUTHORIZED_PARTIES=http://localhost:3000

# Redis — backs the distributed rate limiter (optional; falls back to in-memory)
REDIS_URL=redis://localhost:6379          # or rediss://…@host:port for TLS
# Rate limit: default 100 requests / 60_000 ms per IP (~1.6 req/sec)
# RATE_LIMIT_MAX=100
# RATE_LIMIT_WINDOW_MS=60000

# CORS — browser origins the API accepts (default: the two production
# origins). Opt in to http://localhost:<port> for a local frontend. See docs/cors.md.
# CORS_ALLOWED_ORIGINS=https://console.hitboxcollectibles.com
# CORS_ALLOW_LOCALHOST=true
```

> With neither CORS variable set, a frontend on `http://localhost:3000` is refused by the browser. Set `CORS_ALLOW_LOCALHOST=true`. [cors.md](cors.md) explains how to test the allow-list locally.

> The env loader reads **`.env.local` first, then `.env`** (local wins). Either filename works.

The env is validated at boot ([packages/shared/config/env.ts](../packages/shared/config/env.ts)) — a missing variable prints a readable report and exits instead of crashing at request time.

## 4. Database

```bash
pnpm db:migrate      # merge module schemas → validate → create/apply migration → generate client
```

Day-to-day variants:

```bash
pnpm db:merge        # just regenerate schema.prisma from the partials
pnpm db:generate     # merge + regenerate the Prisma client (after pulling schema changes)
pnpm db:studio       # browse data
pnpm db:seed         # fill the database with realistic dummy data (see below)
```

### Applying schema changes to an existing database

In this order, every time:

```bash
pnpm db:deploy          # apply pending migrations (non-interactive; `db:migrate` prompts)
pnpm db:seed:authz      # reconcile the permission + role catalog
pnpm db:seed:audit      # reconcile the audit event catalog — NOT optional, see below
pnpm db:backfill:v31    # one-off: repair v3.1's column defaults and fill its new tables
```

`db:seed:audit` is not optional on any database. `AuditEvent.eventType` is a
foreign key to `AuditEventType`, so on an unseeded database *every* audited
write in the platform — a release decision, a refund, a SKU edit — fails with a
`500`. All three seeds are idempotent.

`db:backfill:v31` is a one-off for the v3.1 migration and is also idempotent;
what it repairs and why is in
[schema-v3.1-changes.md](schema-v3.1-changes.md) §8.

### Dummy data

`pnpm db:seed` populates **every table** with realistic development data: 5 users, 6 artists, 8 collections, 16 products (with images, spread across trending / new releases / top creators), plus claims, ledger entries, ownership history and buyer collections — so the discover feed, product listings, search and detail endpoints all return real-looking responses immediately.

Each `ArtistCollection` is seeded with a `maximumLimit` (the progress denominator) and one seed user (`liam_collects`) owns products across two collections, so `GET /collections/me/stats` returns meaningful numbers (owned 3 / total 20 = 15%).

#### Admin demo data

```bash
pnpm db:seed:demo       # every business table, sized for the admin dashboard
pnpm db:seed:finance    # just the finance tables, rebuilt from existing data
```

`db:seed:demo` is **destructive**: it deletes and re-creates every business row
(it leaves the `Role` / `Permission` catalog alone). It also clears the four
tables `db:backfill:v31` fills — `NfcTag`, `NfcVerification`, `CogsReconciliation`
and `ExceptionCase` — without re-creating them, so re-run the backfill after it.

`db:seed:finance` is the finance slice on its own. It creates no artist and no
order; it reads the artists, drops, orders and claims already present and
derives the royalty rules, accruals, payout batches, corrections and platform
ledger from them — computing the money with `@hitbox/finance`'s own
`calculateRoyalty` / `resolveRule` / `splitsOf` rather than a second formula
that could drift from the one the API runs. `db:seed:demo` calls it at the end.
What it produces, and the deals it models, are in
[finance/demo-data.md](finance/demo-data.md).

It is **idempotent**: every run wipes and re-creates the catalog data. Real accounts are safe — only users whose `clerkUserId` starts with `seed_` are touched. The script lives at [packages/shared/database/prisma/seed.ts](../packages/shared/database/prisma/seed.ts); edit the `USERS` / `ARTISTS` / `PRODUCTS` arrays at the top to shape the data.

> Never edit `packages/shared/database/prisma/schema.prisma` — it is generated.
> Edit the owning module's partial (e.g. `packages/products/prisma/products.prisma`) and run `pnpm db:migrate`.

## 5. Run

```bash
pnpm --filter backend dev    # backend only (tsx watch)
# or
pnpm dev                     # all apps via turbo
```

```
🚀 Server running on http://localhost:8080
```

Sanity checks:

```bash
curl http://localhost:8080/api/v1/health
curl "http://localhost:8080/api/v1/products?limit=5"
```

## 6. Wire up Clerk (one-time)

Sign-in works immediately, but a user only gets a **local database row** when Clerk's webhook reaches the backend:

1. Expose your local server (e.g. `ngrok http 8080`) or use your deployed URL.
2. Clerk Dashboard → **Webhooks → Add Endpoint** → `https://<host>/api/v1/auth/webhooks/clerk`.
3. Subscribe to **`user.created`**, **`user.updated`**, **`user.deleted`**.
4. Copy the endpoint's **Signing Secret** into `CLERK_WEBHOOK_SIGNING_SECRET` and restart.

Flow after that: sign-up in your frontend → Clerk fires `user.created` → auth module verifies + publishes `auth.user.registered` → users module inserts the `User` row → `GET /api/v1/auth/me` works.

Until the webhook is configured, authenticated calls return `401 AUTH_ACCOUNT_NOT_FOUND` (valid token, no local account).

## 7. Calling protected endpoints

Grab a session token from your frontend (`await session.getToken()` in Clerk's SDK) and:

```bash
curl -H "Authorization: Bearer <token>" http://localhost:8080/api/v1/users/me
```

## 8. Where to go next

| I want to… | Read |
|---|---|
| Understand the architecture, module anatomy, DI, events | [hitbox-architecture.md](hitbox-architecture.md) |
| See every endpoint, params, and error codes | [api-reference.md](api-reference.md) |
| Understand auth validation + run the auth tests (`pnpm --filter @hitbox/auth test`) | [auth-testing.md](auth-testing.md) |
| Add a new feature module | [hitbox-architecture.md 10](hitbox-architecture.md#10-adding-a-new-module-checklist) |
| Change the database schema | [hitbox-architecture.md 8](hitbox-architecture.md#8-hybrid-prisma-architecture) |

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Boot exits with `Invalid environment configuration` | a required `.env` variable is missing — the report lists which |
| `P1001 can't reach database` during migrate | `DIRECT_URL` missing or still contains `-pooler`; Neon may take a few seconds to wake from idle |
| `401 AUTH_ACCOUNT_NOT_FOUND` with a valid login | Clerk webhook not configured yet (step 6) — no local `User` row |
| `401 AUTH_WEBHOOK_INVALID_SIGNATURE` on webhooks | wrong `CLERK_WEBHOOK_SIGNING_SECRET`, or the endpoint URL in Clerk doesn't match |
| Prisma types missing / stale after schema change | run `pnpm db:generate` |
| `Duplicate declaration "model X"` on db:merge | two partials declare the same model — every model has exactly one owner |

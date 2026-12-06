# Production environment (Binaries.nl v0.1.0)

Phase **8** deployment reference for Vercel (SPA + Hono API) and Railway (BullMQ worker + campaign dispatcher). Campaign delivery can run in **simulation** (`QUEUE_SIMULATION_ONLY=true`) or **live** mode (`false`) with a daily send cap.

## Where to configure variables

| Target | Location |
| --- | --- |
| **Vercel (Production / Preview)** | Project → Settings → Environment Variables |
| **Railway worker** | Service using `deploy/railway.worker.toml` → Variables |
| **Railway dispatcher** | Service using `deploy/railway.dispatcher.toml` → Variables |
| **Railway API (optional)** | Service using `deploy/railway.api.toml` — not required if API runs only on Vercel |
| **Local production check** | Copy `.env.production.example` → `.env.production`, fill values, run `npm run env:check:production` |

Vite variables (`VITE_*`) must be set in Vercel for **Production** (and Preview if previews should use the preview URL) because they are baked in at **build** time.

Never prefix secrets with `VITE_`.

## Variable reference

| Variable Name | Purpose | Required/Optional | Service | Secret | Production configuration notes |
| --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | Runtime mode | Optional (Vercel sets `production` on deploy) | Vercel API | No | Use `production` on Railway long-running processes. |
| `APP_NAME` | Product name in auth/UI | Optional | Vercel API, Railway | No | Default `Binaries.nl` if unset. |
| `APP_COMPANY_NAME` | Branding / default sender name | Optional | Vercel API, Railway | No | Used when `SPACEMAIL_SENDER_NAME` is empty. |
| `VITE_APP_URL` | Public site origin for canonical URLs | **Required** (build) | Vercel (build + runtime reference) | No | Must match `FRONTEND_URL` / `BETTER_AUTH_URL`. HTTPS only. Browser auth requests use the current page origin. |
| `VITE_CONTACT_EMAIL` | Public contact on marketing pages | Optional | Vercel (build) | No | Safe to expose in frontend bundle. |
| `FRONTEND_URL` | CORS + Better Auth trusted origins base | **Required** (API) | Vercel API | No | Same origin as `VITE_APP_URL`. Apex/www pairs added automatically for public hostnames. Not required on Railway worker/dispatcher. |
| `BETTER_AUTH_URL` | Better Auth `baseURL` | **Required** (API) | Vercel API | No | Must match `FRONTEND_URL` origin. Cookies use `secure` when URL is `https://`. Not required on Railway worker/dispatcher. |
| `BETTER_AUTH_SECRET` | Session/signing secret | **Required** | Vercel API, Railway | **Yes** | ≥ 32 characters; unique per environment; rotate invalidates sessions. |
| `AUTH_EMAIL_DELIVERY` | Auth email transport | **Required** | Vercel API, Railway | No | Production must be `smtp` or `resend` (`env:check:production` rejects `console`). |
| `SMTP_HOST` | Auth transactional SMTP host | Required if `AUTH_EMAIL_DELIVERY=smtp` | Vercel API, Railway | No | Separate from `SPACEMAIL_*` (operational mailbox). |
| `SMTP_PORT` | Auth SMTP port | Required if smtp | Vercel API, Railway | No | `465` (TLS) or `587` (STARTTLS) per `server/lib/email.ts`. |
| `SMTP_USER` | Auth SMTP username | Required if smtp | Vercel API, Railway | **Yes** | |
| `SMTP_PASS` | Auth SMTP password | Required if smtp | Vercel API, Railway | **Yes** | |
| `SMTP_FROM` | Auth email From address | Required if smtp | Vercel API, Railway | No | Valid address when using a non-Resend SMTP server. |
| `RESEND_API_KEY` | Resend API credential | Required if `AUTH_EMAIL_DELIVERY=resend` or mailbox sending is used | Vercel API, Railway | **Yes** | Resend delivery uses its HTTPS API; keep server-side only and never use a `VITE_` variable. |
| `RESEND_FROM_EMAIL` | Verified outbound / default From | Required if Resend is used | Vercel API, Railway | No | Auth, Settings tests, and composer default From. Production canonical address: `sales@mail.binaries.nl` on the verified `mail.binaries.nl` subdomain (SPF/DKIM). |
| `RESEND_INBOUND_EMAIL` | Resend receiving Inbox address | Optional | **Vercel API** | No | Exact address for Resend `GET /emails/receiving?to=` (case-sensitive). Production sales inbox: `sales@mail.binaries.nl`. Requires `RESEND_API_KEY` with **receiving** permission (send-only keys cannot list inbound mail). Other Resend inboxes (e.g. `security@…`) are not shown. |
| `CAMPAIGN_FROM_EMAIL` | Campaign delivery From | Optional | **Railway worker** | No | When set, live campaign sends use this From. Production: `sales@mail.binaries.nl` (same as `RESEND_FROM_EMAIL` / inbound). |
| `CAMPAIGN_REPLY_TO_EMAIL` | Campaign delivery Reply-To | Optional | **Railway worker** | No | When set, used as Reply-To on campaign messages. If unset, Reply-To mirrors the resolved campaign From. |
| `DATABASE_URL` | PostgreSQL for Drizzle/Better Auth | **Required** | Shared (Vercel + Railway) | **Yes** | Neon pooled URL with `sslmode=require` for the running app. See `docs/DATABASE-CONNECTIVITY.md`. |
| `DATABASE_POOL_MAX` | postgres.js pool size | Optional | Railway / local long-running | No | Default `10`. Ignored on Vercel, which keeps a single connection. Cap `20`. |
| `DATABASE_CONNECT_TIMEOUT_MS` | TCP connect timeout | Optional | Shared | No | Rounded up to seconds. Default `10000` long-running, `8000` on Vercel. |
| `REDIS_URL` | BullMQ/ioredis connection | Required if `QUEUE_ENABLED=true` | Shared | **Yes** | `redis://` or `rediss://` only — not Upstash REST HTTPS URL. Production should use `rediss://`. |
| `QUEUE_ENABLED` | Enable queue features | Optional (default `false`) | Vercel API + Railway | No | Set `true` when Redis is configured. Railway worker/dispatcher exit if `false`. |
| `QUEUE_SIMULATION_ONLY` | Simulation vs live campaign delivery | **Required** | Vercel API + Railway | No | `true` = simulate only. `false` = real Resend/SMTP sends on the worker. |
| `QUEUE_DAILY_SEND_CAP` | Hard stop before provider call | Optional | Railway worker | No | Default `2000` accepted sends per UTC day (namespace-wide Redis counter). |
| `QUEUE_NAMESPACE` | BullMQ queue name prefix | Optional | Shared | No | Default `kivorenta` → `{namespace}-campaign-dispatch` and `{namespace}-email-processing`. |
| `QUEUE_WORKER_CONCURRENCY` | Worker parallelism | Optional | Railway worker | No | Default `2`. |
| `QUEUE_MAX_JOBS_PER_SECOND` | Rate limit | Optional | Railway worker | No | Default `5`. Prefer `1`–`2` for live delivery. |
| `QUEUE_MAX_ATTEMPTS` | Job retry cap | Optional | Vercel API, Railway | No | Default `3`. |
| `QUEUE_JOB_RETENTION_DAYS` | BullMQ retention | Optional | Vercel API, Railway | No | Default `7`. |
| `QUEUE_SIMULATION_DELAY_MS` | Simulated send delay | Optional | Railway worker | No | Default `25`. Ignored for live delivery. |
| `SPACEMAIL_IMAP_HOST` | Incoming mailbox IMAP host | Required for Inbox/Sent | Vercel API | No | Must be `mail.spacemail.com`. Resend is outbound only and does not provide inbox/IMAP access; without these vars, Inbox/Sent stay unavailable and Sending history holds outbound records. |
| `SPACEMAIL_IMAP_PORT` | IMAP port | Required for mailbox | Vercel API | No | `993` with `SPACEMAIL_IMAP_SECURE=true`. |
| `SPACEMAIL_IMAP_SECURE` | IMAP TLS | Required for mailbox | Vercel API | No | |
| `SPACEMAIL_EMAIL` | Spacemail IMAP login / default Reply-To for non-campaign mail | Required for IMAP Sent/folders | Vercel API | No | Still used for Spacemail IMAP Sent and folder browsing. Composer/Settings default Reply-To when set. Prefer `RESEND_INBOUND_EMAIL` for the app Inbox when using Resend receiving. |
| `SPACEMAIL_PASSWORD` | Mailbox password | Required for mailbox | Vercel API | **Yes** | |
| `SPACEMAIL_SENDER_NAME` | Display name for sends | Optional | Vercel API | No | |
| `MAIL_TEST_RECIPIENTS` | Optional allowlist for single-recipient test sends | Optional | Vercel API | No | Comma-separated; legacy `SPACEMAIL_TEST_RECIPIENTS` and `SPACEMAIL_TEST_RECIPIENT` are supported. |
| `USER_INVITATION_TTL_HOURS` | Admin invitation expiry | Optional | Vercel API | No | Default `48`. |
| `PORT` | HTTP listen port | Optional | Railway API only | No | Default `3001`; ignored by Vercel Functions. |
| `VERCEL` | Serverless flag | Auto | Vercel | No | Set by the platform. Forces a 1-connection pool and skips the access-control seed on the request path. |
| `APP_ENV_FILE` / `SENDSTACK_ENV_FILE` | Local env file path | Optional | Local CLI only | No | e.g. `.env.production` for scripts. |
| `BOOTSTRAP_ADMIN_*` | First super-admin CLI | Optional | Local CLI only | **Yes** (password) | Not for Vercel runtime; run `npm run bootstrap:admin` against production `DATABASE_URL` from a trusted machine. |
| `SECURITY_ROTATION_EMAIL` | Password rotation flag CLI | Optional | Local CLI | No | |
| `SENDSTACK_DB_RESET_CONFIRM` | Destructive DB reset guard | Optional | Local CLI | No | Must be `yes` to run `db:reset`. |
| `QUEUE_SIMULATION_FORCE_FAIL` | Test hook | Optional | Dev/test only | No | Do not set in production. |

### Resend sending domain

Verify a dedicated sending subdomain in Resend (`mail.binaries.nl`), publish the SPF/DKIM records Resend provides, and set `RESEND_FROM_EMAIL=sales@mail.binaries.nl` on **Vercel and Railway** (Settings shows this value as the sending address). Use the same address for `RESEND_INBOUND_EMAIL` and worker `CAMPAIGN_FROM_EMAIL` / `CAMPAIGN_REPLY_TO_EMAIL` so campaign replies land in the sales Resend inbox. Run migration `0017_rewrite_support_sender_to_sales` (`npm run db:migrate`) to rewrite existing draft/campaign `sender_email` rows from `support@mail.binaries.nl` to `sales@mail.binaries.nl`. Use the records and status shown by Resend rather than copying DNS values from another account. A separate subdomain can isolate legitimate sending reputation; it must not be used to evade spam, abuse, or provider enforcement. Continue to send only appropriate mail to recipients with valid consent.

### Daily send cap

Live campaign delivery reserves one slot per accepted attempt via Redis `INCR` on `{QUEUE_NAMESPACE}:daily-sends:YYYY-MM-DD` (UTC day, TTL until UTC midnight). The counter is shared across all workers using the same `REDIS_URL` and namespace. Default `QUEUE_DAILY_SEND_CAP=2000`. When the cap is reached, jobs are skipped with `daily_cap_exceeded` (not retried as sends). Failed provider calls release the reserved slot.

## Service matrix (minimum sets)

### Vercel — Production build

- `VITE_APP_URL`
- `VITE_CONTACT_EMAIL` (optional)

### Vercel — Production serverless API (`api/index.ts`)
All of **server core** from `server/env.ts`, plus queue vars if campaigns/queue UI are used, plus `RESEND_*` and `SPACEMAIL_*` if mailbox/composer features are used:

- `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `FRONTEND_URL`
- `AUTH_EMAIL_DELIVERY`, `RESEND_*` (when using Resend for auth mail)
- `QUEUE_ENABLED`, `QUEUE_SIMULATION_ONLY`, `QUEUE_DAILY_SEND_CAP`, `REDIS_URL`, `QUEUE_NAMESPACE`
- `RESEND_*` for outbound Resend mail; `RESEND_INBOUND_EMAIL` for the app Inbox via Resend receiving; `SMTP_*` to enable Spacemail SMTP selection; `SPACEMAIL_IMAP_*`, `SPACEMAIL_EMAIL`, `SPACEMAIL_PASSWORD` for Spacemail IMAP Sent/folders (optional if only Resend inbound Inbox is needed).
- `APP_NAME`, `APP_COMPANY_NAME` (optional)

BullMQ **workers do not run inside Vercel Functions**; enqueue/API operations use Redis from Vercel; processing runs on Railway.

### Railway — email processing worker

`loadWorkerEnv()` + `loadQueueEnv()` — core DB/queue credentials (public auth URLs not required):

- `DATABASE_URL`, `BETTER_AUTH_SECRET`
- `AUTH_EMAIL_DELIVERY` and its selected provider variables (for live send)
- `QUEUE_ENABLED=true`, `REDIS_URL`, `QUEUE_NAMESPACE`
- For **live** delivery: `QUEUE_SIMULATION_ONLY=false`, `QUEUE_DAILY_SEND_CAP=2000`, `QUEUE_MAX_JOBS_PER_SECOND=2`, plus `RESEND_API_KEY` + `RESEND_FROM_EMAIL` (or SMTP_*), and optionally `CAMPAIGN_FROM_EMAIL` / `CAMPAIGN_REPLY_TO_EMAIL` (e.g. both `sales@mail.binaries.nl`)
- For **simulation**: `QUEUE_SIMULATION_ONLY=true` (default for environments that have not explicitly enabled live sending; no outbound mail required on the worker)

Does **not** need `VITE_*`, `BETTER_AUTH_URL`, or `FRONTEND_URL`. `SPACEMAIL_*` only if IMAP sent-copy is required (not used for campaign bulk).

### Railway — campaign dispatcher

Same as worker for queue/Redis (`loadWorkerEnv()`). Does not send mail itself. Must share `REDIS_URL` and `QUEUE_NAMESPACE` with the worker and Vercel API. Set `QUEUE_SIMULATION_ONLY` consistently with the worker so enqueue UI labels match delivery mode.

### Live campaign verification checklist

1. Resend: sending domain verified; `sales@mail.binaries.nl` (or chosen campaign address) accepted; inbox exists for replies.
2. Railway worker: `QUEUE_SIMULATION_ONLY=false`, `QUEUE_DAILY_SEND_CAP=2000`, `CAMPAIGN_FROM_EMAIL=sales@mail.binaries.nl`, `CAMPAIGN_REPLY_TO_EMAIL=sales@mail.binaries.nl`, `RESEND_API_KEY`, and worker `RESEND_FROM_EMAIL=sales@mail.binaries.nl` (same canonical address as Vercel).
3. Railway dispatcher: queue enabled; same Redis/namespace; no mail credentials required.
4. Controlled live campaign: confirm delivered / skipped / failed / retried / `daily_cap_exceeded` in queue UI; consent, suppression, and idempotency still apply.
5. Reply probe: one recipient replies → message arrives in the Resend campaign inbox.
6. Evidence (sanitized): deployment revision, env **key names** only, campaign ID, sample Resend message IDs — never API keys.

## Deployment compatibility notes

| Area | Status / notes |
| --- | --- |
| Hono on Vercel | `vercel.json` rewrites `/api/*` → `api/index.ts` (Node runtime, 120s max). |
| Better Auth | `basePath` `/api/auth`; production cookies `secure` + `httpOnly` + `sameSite=lax`. |
| CORS | Allowed browser origins from `authTrustedOrigins(FRONTEND_URL)`. |
| PostgreSQL | `postgres` driver with serverless-friendly pooling when `VERCEL` is set. |
| Redis | Required for queue enqueue/status when `QUEUE_ENABLED=true`. |
| IMAP | Runs in API handlers; subject to serverless timeouts — large mailboxes may need pagination limits in app code. |
| Individual / test send | Uses Resend; Settings test-list stays small and sync on Vercel. |
| Inbox | Resend receiving when `RESEND_INBOUND_EMAIL` is set (filtered to that address); otherwise Spacemail IMAP `INBOX`. |
| Campaign send | Simulation when `QUEUE_SIMULATION_ONLY=true`; live BullMQ delivery when `false`. |

## Shared organization workspace

Lists, recipients, campaigns, and queue jobs are owned by the synthetic user `org_workspace` (migration `0018_share_org_workspace_data`). If the app deploys with that scoping before the migration runs, existing rows remain under real user ids and look “missing”, and `POST /api/contact-lists` can fail with SQLSTATE `23503` until the workspace user exists.

```bash
# Read-only ownership / workspace checks (requires reachable DATABASE_URL)
npm run db:diagnose-org-workspace

# After a backup/snapshot, apply pending migrations including 0018
npm run db:migrate
```

## Validation

```bash
npm run env:check:production
# optional explicit file:
npm run env:check -- --production --file=.env.production
```

`npm run queue:check:production` validates Redis connectivity when queue is enabled (requires real `REDIS_URL`; do not run against production until credentials are final).

## Security checklist

- [ ] `.env.production` is gitignored (`.env.*` with `!.env.example`).
- [ ] `.env.production.example` contains no secrets (safe to commit).
- [ ] No secrets in `docs/` or `VITE_*` variables.
- [ ] Production URLs use HTTPS and align across `VITE_APP_URL`, `FRONTEND_URL`, `BETTER_AUTH_URL`.
- [ ] `QUEUE_SIMULATION_ONLY` intentionally set (`true` for dry-run, `false` only when worker has mail credentials + daily cap).
- [ ] Migration `0015_campaign_delivery_statuses` applied before enabling live delivery.
- [ ] Migration `0018_share_org_workspace_data` applied so shared lists/recipients/campaigns/queue jobs are visible under `org_workspace`.
- [ ] Development `.env` credentials are not copied to production without a deliberate rotation strategy.

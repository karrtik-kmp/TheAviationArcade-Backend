# Plan: Website contact form (T23, ruling D2), migration 0039, API 0.44.0

Status: **proposed, rulings in, awaiting the plan gate** (2026-12-08). Source: `../../tasks/todo.md` "Task 23"; TASKS.md "W3 / D2".
The website form (T24) and the nginx IP forwarding (T25) belong to other sessions.

`POST /v1/public/contact` is public. A visitor sends name, email, subject, category and message.
- The row is stored in Postgres first.
- The server then emails it to `atc@playairplanegames.com` over SMTP, with credentials from a key-folder file.
- With no SMTP configured, the row stays `pending` and the route answers 202.
- There is no Admin inbox. Bodies are never logged. Rows are deleted after 12 months.

## User rulings (2026-12-08)

- **C1 Honeypot.** An optional sixth body field `website` must be absent or `""`. If it is non-empty, the route answers 202 `{status:"queued"}`
  and writes nothing. The website form must render the field hidden, off-screen and not tab-focusable (tell the website session).
- **C2 Validation error.** An invalid body is **422 `contact_invalid`** with `fields: [names]`, never the values. Malformed JSON and an
  oversize body stay 400 `invalid_request`.
- **C3 Limits.** **5 per IP per hour** (`CONTACT_PER_IP_PER_HOUR`) plus a **global 200 per hour** (`CONTACT_GLOBAL_PER_HOUR`). Over either
  limit is 429 `rate_limited` with `Retry-After`. Both are env settings. The existing public tier (60/min) also applies.
- **Mailer:** `nodemailer` **10.6.1**, pinned exactly (researched 2026-12-08: published 2026-11-20, past every address-parser advisory confirmed
  fixed, ships its own types, so **no `@types/nodemailer`**). 10.6.4 becomes eligible on 2026-12-20.

## Decisions

1. **Send model: store first, then one inline attempt, with a worker for retries.** Both paths call one `deliver(id)`.
   - Storing first means an SMTP outage or a crash never loses a message.
   - The inline attempt is capped at 8 s. On a timeout the row is `failed`, the worker retries it, and the caller gets 202.
2. **201 `{status:"sent"}`** when the inline send succeeds. **202 `{status:"queued"}`** otherwise: SMTP unset, a failure or timeout, or the
   honeypot. The caller never sees an SMTP error, and the 202 body is identical in every case.
3. **Statuses `pending | sent | failed`.** The worker retries while `attempts < 6`; at 6 the row stays `failed`. Backoff from
   `next_attempt_at`: 1 min, 5 min, 30 min, 2 h, 6 h. The worker ticks every 60 s with jitter, at most 10 rows per tick.
4. **Claim lease.** `UPDATE ... SET next_attempt_at = now() + 2 min WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`.
   - The inline attempt takes the same lease, so the worker cannot double-send.
   - Delivery is at-least-once: a crash after SMTP accepts but before the status write can send twice. To limit the damage, the
     `Message-ID` is stable (`<contact-{id}@playairplanegames.com>`). Accepted.
5. **Worker.** Copy `src/admin-refresh/cleanup-worker.ts` and `src/ugs/mirror-worker.ts`: `setTimeout`, `unref`,
   `OnModuleInit`/`OnModuleDestroy`, `DrainState`, and `autoStart` off when `APP_ENV=test`. `run()` is exposed to tests. `SKIP LOCKED`
   makes several instances safe. No cron and no systemd timer.
6. **Limits** (Unicode code points, trimmed):
   - `name` 1-100;
   - `email` 3-254, `z.email()`, no whitespace or control characters;
   - `subject` 1-150;
   - `message` 10-3000;
   - `category` one of `general`, `support`, `partnership`.

   Name, subject and email are single-line: they refuse every `\p{Cc}` (CR, LF, tab), U+2028/2029 and bidi controls, as the marketplace
   importer does. The message allows `\n` and `\t`, normalises `\r\n`, and refuses other control characters and NUL. Check that the JSON
   body limit holds 3000 × 4 bytes.
7. **Mail shape.**
   - `From` is the fixed `SMTP_FROM`. `To` is `CONTACT_TO`. `Reply-To` is the sender's validated bare address.
   - Subject: `[Contact: {category}] {subject}`. The body is plain text: name and email lines, then the message.
   - nodemailer runs with `disableFileAccess`, `disableUrlAccess`, `requireTLS` outside local, and timeouts of 5 s connection, 5 s greeting,
     10 s socket.
   - No auto-reply goes to the sender.
   - CR and LF are refused by our own validation; we do not rely on nodemailer's undocumented sanitising.
8. **Logging.**
   - One line per event: `contact id=<n> category=<c> status=<s> attempt=<k>`. Never the name, email, subject or message.
   - SMTP errors log only nodemailer's `code` and `responseCode`, never `error.message`. `last_error` stores the same short code (at most
     64 characters).
   - The client IP is neither stored nor logged.
9. **Rate-limit keys.**
   - Mirror the guest-create mechanism (`GUEST_CREATE_PER_IP_PER_HOUR`, `src/platform/ip-bucket.ts`): `contact:ip:<ipBucket>`, plus one
     `contact:global` key, both in `ThrottlerStorage` over a 1 h window.
   - Both are counted before validation and before any database write, so invalid bodies count too.
   - `TRUST_PROXY=1` makes `req.ip` the forwarded visitor.
10. **Retention.** The worker runs an hourly pass that deletes rows with `created_at < databaseNow - interval '12 months'`, whatever their
    status. It works in batches of 1000 (at most 20 per run) and logs the count only.
11. **Mailer interface.** A `Mailer` interface (`send(msg): Promise<void>`) behind the DI token `CONTACT_MAILER`. Tests override it with a
    fake.

## Open (not blocking)

- **Privacy:** name, email and message are kept 12 months. Erasure on request is manual SQL by the operator. Raise the privacy-page line with
  the website or Josh.
- **Josh Q15:** the SMTP host, port, security mode, user, password file and From address. Until they arrive, hosted dev and live stay
  `pending`.

## Schema (migration 0039; `SET LOCAL lock_timeout = '5s'`)

Table `contact_messages`:

| Column | Type and constraints |
|---|---|
| `id` | bigint identity |
| `category` | CHECK in the three values |
| `name` | 1-100 |
| `email` | 3-254 |
| `subject` | 1-150 |
| `message` | 1-3000 |
| `status` | CHECK `pending`/`sent`/`failed`, default `pending` |
| `attempts` | int ≥ 0, default 0 |
| `next_attempt_at` | timestamptz, default now() |
| `sent_at` | nullable |
| `last_error` | at most 64 characters |
| `created_at` | timestamptz |

Also:
- a CHECK that `(status = 'sent') = (sent_at IS NOT NULL)`;
- index `contact_due_idx (next_attempt_at) WHERE status <> 'sent'`;
- an index on `(created_at)`.

## Route and contract (openapi 0.44.0)

`POST /v1/public/contact`, `@Public() @SkipClientVersion()`, no-store.

| Status | Code | When |
|---|---|---|
| 201 | — | `{status:"sent"}` |
| 202 | — | `{status:"queued"}` |
| 400 | `invalid_request` | malformed JSON or oversize body |
| 422 | `contact_invalid` | invalid body; `fields[]` lists the field names |
| 429 | `rate_limited` | per-IP or global limit; `Retry-After` |
| 503 | — | database unavailable |

New schemas: `ContactRequest` (five fields plus the optional `website`), `ContactResult`, `ContactCategory`.

## Config (`src/config/config.module.ts`, `.env.example`)

| Variable | Default and rules |
|---|---|
| `SMTP_HOST` | — |
| `SMTP_PORT` | 587 |
| `SMTP_SECURITY` | `starttls` \| `tls` |
| `SMTP_USER` | — |
| `SMTP_PASSWORD_FILE` | read with `readKeyFile` |
| `SMTP_FROM` | — |
| `CONTACT_TO` | `atc@playairplanegames.com` |
| `CONTACT_PER_IP_PER_HOUR` | 5 |
| `CONTACT_GLOBAL_PER_HOUR` | 200 |

- `smtp` is undefined unless host, user, password file and from are all set.
- A partial set stops startup with an error that names the setting only, following the Bunny pattern.
- The password is never logged.

## Slices (no file in two slices)

- **S1 Schema, config, dependency (sonnet).**
  - Files: `src/db/schema.ts`, `drizzle/0039_*` plus meta, `src/config/config.module.ts`, `.env.example`, `src/common/errors.ts`
    (`contact_invalid`), `package.json` plus the lock file (`nodemailer` 10.6.1 exact), `test/config.test.ts`,
    `test/migration-0039.e2e.test.ts`.
- **S2 Logic and tests (sonnet).**
  - Files: new `src/contact/*` (module, controller, service, schema, mailer, worker), one line in `src/app.module.ts`,
    `test/contact.test.ts` (unit, **registered in the `vitest.config.ts` include list**), `test/contact.e2e.test.ts`, and the
    `test/api.test.ts` route-count guard.
- **S3 Contract (sonnet), after S2.** Files: `docs/openapi.yaml` 0.44.0 and `test/openapi.e2e.test.ts`.
- **S4 Docs (haiku), in parallel with S3.** Files: `docs/TASKS.md` (the W3/D2 row in progress plus the rulings), a "Contact" section in
  `docs/ARCHITECTURE.md`, a `docs/setup/smtp.md` stub, and the README env table.

### e2e for S2 (fake `Mailer`, test database)

- **Success:** 201, the row is `sent` with `sent_at` set and `attempts` 1, and exactly one send. Reply-To is the sender and From is the
  configured address.
- **SMTP unset:** 202 and `pending`. After SMTP is configured, `worker.run()` sends it.
- **Failure and retry:**
  - a failed send is 202 and `failed`, with attempts 1 and a short `last_error`;
  - the row is not due before `next_attempt_at`;
  - forced time plus `run()` retries it;
  - it is terminal at 6.
- **Lease:** a leased row is not picked, and two concurrent `run()` calls send once.
- **Rate limit:**
  - with `TRUST_PROXY=1` and `X-Forwarded-For`, the third request from one visitor is 429 with `Retry-After`, while another visitor
    passes;
  - without a trusted proxy, a spoofed header doesn't escape the limit;
  - invalid bodies count;
  - the global cap is 429 across IPs.
- **422 `contact_invalid`:** returns the field names and no values, and stores nothing, for:
  - an unknown key, a missing field, a bad category, a bad email;
  - CR/LF in the name or subject, a body that is too long, control characters in the message.
- **Header injection:** `\r\nBcc:` in the name, subject or email is refused. A unit test checks the built mail object's headers.
- **Honeypot:** a filled `website` gives 202 and no row.
- **No body in the logs:** sentinel strings in every field are never logged, on both the success path and the failing path (a mailer error
  that contains the sentinel).
- **Retention:** rows 13 months old (every status) are deleted, a row 11 months old is kept, and the log carries only the count.

## Amendments after the plan gate (2026-12-08: senior-lead, backend-expert, both "approve with changes")

These override the sections above where they differ.

- **K1 Hard gate:** S1 starts only after the staff-grants wave (0038, API 0.43.0) is committed and pushed. The 0039 snapshot is generated from
  the 0038 head, and the openapi base is 0.43.0.
- **K2 Slices restructured.**
  - **S1** also owns `test/schema-parity.ts`: `EXPECTED_ENUM_CHECKS` gets the category and status CHECKs, and `RULE_CHECKS` gets the
    `sent_at` rule.
  - **S2** also owns `vitest.config.ts` (register `test/contact.test.ts`), `docs/openapi.yaml` 0.44.0 and `test/openapi.e2e.test.ts`. The old
    S3 is merged into S2, so the wave has no interim red: `contact_invalid` moves from S1 to S2 in `src/common/errors.ts`.
  - **S3 (haiku) docs** is the old S4, plus:
    - "no Admin inbox" in the ARCHITECTURE and README "deliberately don't build" lists;
    - the 12-month retention line.
  - The test gate runs once, at the end of the wave.
- **K3 Insert already leased (race fix).** When SMTP is configured, the row is INSERTed with `attempts = 1` and
  `next_attempt_at = now() + 5 min`, then sent inline. When SMTP is unset, it is inserted with `attempts = 0`, due now, as `pending`. The worker
  therefore cannot claim a fresh row before the inline send.
- **K4 Lease and guarded writes.**
  - Claim: `UPDATE ... SET attempts = attempts + 1, next_attempt_at = now() + interval '5 min' WHERE id IN (SELECT id ... WHERE status <> 'sent'
    AND attempts < 6 AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED) AND status <> 'sent' AND
    attempts < 6 RETURNING id, attempts`.
  - The worker claims **one row per loop**, at most 10 per tick, and checks `stopped` and `drain.draining` between rows.
  - Claim and commit first; the send happens outside any transaction.
  - Every finishing write is `... WHERE id = $1 AND attempts = $claimed AND status <> 'sent'`. When 0 rows are affected it logs "stale lease"
    (id only). Never guard on a timestamp.
  - An inline timeout (8 s) writes nothing. The still-running send finishes through the same guarded write, and the caller gets 202.
  - Backoff after a failure (counted from the failure): 1 min, 5 min, 30 min, 2 h, 6 h. The 5-minute lease covers a slow send.
  - `run()` returns at once and claims nothing while SMTP is unset.
- **K5 Rate-limit mechanics.**
  - The body is `@Body() body: unknown`. The handler calls a `ContactLimit` provider first, then `safeParse` in the service, which throws the
    422. This copies `src/players/guest-limit.ts:25-31`: `storage.increment` with throttler names `contact-ip` and `contact-global`, and on
    `isBlocked` a 429 with `Retry-After`.
  - The IP bucket is counted first, then the global one. Refused calls are not counted, so one flooding IP does not use up the global 200.
  - The store is the shared postgres throttler. Under `RATE_LIMIT_STORE=memory`, or when the store degrades (fail-open), both limits are per
    process (documented).
  - Accepted risk: a botnet can fill the global 200 and lock real visitors out for up to an hour.
  - Accepted (review 2026-12-08): a call refused by the global cap has already counted in its IP bucket.
  - The e2e sets `CONTACT_PER_IP_PER_HOUR=2` for the "third request is 429" case.
  - `test/api.test.ts` uses limits high enough that its probe doesn't pollute the counters.
- **K6 TRUST_PROXY.** Startup is refused when `APP_ENV=production`, SMTP is configured and `TRUST_PROXY` is false (extend the check at
  `config.module.ts:417`). Add a config test. Without the proxy setting, the whole world would share one 5/hour bucket.
- **K7 Status table fixes.**
  - Oversize is **413 `invalid_request`** (`api-exception.filter.ts:38` keeps 413); malformed JSON is 400.
  - The 422 body is `{fields: [...], error: {code, message, requestId}}`, with `extra` at the top level (`errors.ts:64-73`).
  - `fields` holds only allowlisted names (`name`, `email`, `subject`, `category`, `message`, `website`). An `unrecognized_keys` issue maps to
    `"body"`, so client key names are never echoed.
  - The 16 kb JSON limit stays. Test a maximum payload (3000 emoji plus the other fields at their maximum) and expect 201 or 202.
- **K8 Validation and mail.**
  - Also refuse `\p{Cf}`. The sender's name goes in the body only; Reply-To is the bare validated address.
  - Pass an explicit `envelope: {from, to}`.
  - Refuse these emails: a quoted local part, `a@b.co,c@d.co`, `a@b.co>`.
  - The header-injection test builds the real MIME through nodemailer's `jsonTransport` or `streamTransport`, not only the fake `Mailer`.
  - Use `char_length` in the CHECKs. `last_error` is truncated to 64 in code.
- **K9 Indexes and retention.**
  - `contact_due_idx (next_attempt_at) WHERE status <> 'sent' AND attempts < 6`.
  - Retention runs inside the same worker every hour. It selects ids `WHERE created_at < now - interval '12 months' ORDER BY created_at
    LIMIT 1000 FOR UPDATE SKIP LOCKED`, then deletes by id, at most 20 batches.
- **K10 Extra e2e cases.**
  - The insert-as-leased row is not picked by an immediate `run()`.
  - A late success after the worker re-claims the row is rejected by the `attempts` guard.
  - Two concurrent `run()` calls with a blocking fake send once.
  - A send still running when its lease expires is retried exactly once.
  - An IP-limit refusal does not count against the global cap (a global refusal still counts in the IP bucket, accepted under K5).
  - The 413 oversize case.
  - `onModuleDestroy` during a blocked send resolves after that one send and claims no more rows.
  - The config tests: a partial SMTP set, a password file inside the repo, a missing file, and the production check without TRUST_PROXY.

## Verification

- Run `npm run typecheck`, `npm test`, the full `npm run test:e2e`, `npm run build`, `npm run db:generate` (no changes) and
  `npm run contracts:write`, all from PowerShell.
- Run one `code-reviewer` pass, then commit and push. Report to the design-docs session.
- No hosted environment change: the hosted send waits on Q15 and the user's sign-off.

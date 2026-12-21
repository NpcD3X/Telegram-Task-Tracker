# Admin management, silent mode and logs — report

- PR: https://github.com/NpcD3X/Telegram-Task-Tracker/pull/17 (draft, not merged)
- Branch: `agent/admin-mgmt`
- Head at report time: `694b5f3` (`Import file cap: 1 MB before parsing`)
- Tests: **248 passed, 0 failed** (`npm test`, Node 22.24.0)
- CI: `tests` pass on `694b5f3` (push run 50762605730, pull-request run 50762611066)
- Live D1: **not touched**; no migration was applied and no deploy was run.

This report is on its own branch (`agent/report-admin-mgmt`) and is never merged.

## Scope delivered

1. **Silent gate and admin core**: migration 0004, `src/admin.js`, one explicit `ctx.policy`, shared `makeCtx()` test helper, silent-gate matrix.
2. **Admin management menu**: sync status, diagnostics, switches, panic/restore, admin list with add/remove/permissions and confirm tokens.
3. **Activity log**: writes for every private command/callback/`/task`, silent and denied events, system events, super-admin views, bounded pruning.
4. **Data tools**: data checks, failed/outbox list and retry, audit viewer, impact, confirmed CSV export.
5. **Import pipeline**: migration 0005, Telegram Desktop JSON/CSV/pasted rows, dry run, confirm, dedupe, chunks, retry failed rows, undo.
6. **Docs and test map**: README, SPEC, TEST-MAP.

## Design decisions

### One policy object, no hidden globals
`index.js` builds the env half (`SUPER_ADMIN_ID`, `FORCE_REPLIES`) with `policyFromEnv`. `handleWebhookRequest` adds the three silent switches and passes one `ctx.policy` through `processUpdate` to `handlePrivateCommand`, `handleCallback` and `handleGroupTaskCommand`. Tests use `tests/helpers/context.mjs`, whose `makeCtx()` defaults to replies on for everyone. A silent test passes switches explicitly.

### Fail-safe order
1. `FORCE_REPLIES=1`
2. super admin always replies
3. missing/invalid `SUPER_ADMIN_ID`: admins reply, Admin management disabled
4. settings unreadable: members silent, admins and super admin reply
5. `silent_everyone`
6. `silent_admins`
7. `silent_members`

Setters follow the members switch unless they are admins. The super admin is never silenced. The default is `silent_members=true`, `silent_admins=false`, `silent_everyone=false`.

### trial_mode is a label
`trial_mode` is stored and shown as `TRIAL` in `/status` and the daily digest header. It changes no reply, tracking or scoring behaviour.

### Silence purge
When a silence switch or panic newly silences members/admins, queued-but-unsent direct private replies and callback answers for those roles are deleted. Group posts (negative chat ids), known admin-alert prefixes (`digest:`, `digest-missing:`, `health:`, `anon-warning:`, `left-member:`, `failed-update:`) and the super admin are never touched. Panic purges both roles even if one was already silent.

### Import adapters
Telegram Desktop JSON, CSV and pasted rows share one pipeline. XLSX was dropped by owner decision; no dependency was added.

## Schema

Migration `migrations/0004_admin_activity.sql` is additive:

```sql
CREATE TABLE IF NOT EXISTS admins (
  user_id INTEGER PRIMARY KEY, role TEXT NOT NULL DEFAULT 'admin',
  permissions TEXT NOT NULL DEFAULT '', added_by INTEGER, added_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, created_by INTEGER,
  created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'dry_run',
  counts TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor_id INTEGER,
  actor_role TEXT, kind TEXT NOT NULL, action TEXT, target TEXT,
  outcome TEXT NOT NULL, reason TEXT
);
CREATE TABLE IF NOT EXISTS admin_confirms (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, action TEXT NOT NULL,
  target TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
```

Migration `migrations/0005_import_items.sql` adds parsed import rows:

```sql
CREATE TABLE IF NOT EXISTS import_items (
  batch_id TEXT NOT NULL, seq INTEGER NOT NULL, chat_id INTEGER,
  message_id INTEGER, posted_at INTEGER, topic_id INTEGER, sender_id INTEGER,
  kind TEXT NOT NULL, reply_to INTEGER, links_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', error TEXT,
  PRIMARY KEY (batch_id, seq)
);
```

Both are `CREATE ... IF NOT EXISTS` only; no drops, renames or destructive changes. The owner applies reviewed migrations through the agreed schema route. The README now says explicitly: never run a live migration from an agent session.

## Environment

- `SUPER_ADMIN_ID` — owner id; enables Admin management, never silenced.
- `FORCE_REPLIES` — optional; `1` is break-glass for every silence switch.
- `ADMIN_IDS` — bootstrap admins; keep current powers and are locked against removal/demotion through the bot.

Existing variables are unchanged. No new secret is stored in the repository.

## Menu map

`/admin` and the **Admin management** button on `/start` and `/menu`:

- Sync status — failed updates, unsent outbox, webhook last hour, last digest/update/import, recent changes; verdict rule stated in the screen.
- Diagnostics — role, current decision, reason, `SUPER_ADMIN_ID` configured, `FORCE_REPLIES`, switch values.
- Switches — `trial_mode` and `chat_messages_enabled`, each with a confirm step.
- Silence everyone / Restore replies — confirm token; purge as above.
- Admins — all env and bot-added admins with role/source/permissions; add, remove, edit permission groups. Super admin only for changes.
- Audit log — last entries, paginated.
- Logs — members/admins/denied/silenced filters, pagination, per-user first/last seen, seven-day usage.
- Data checks — blank X handles, missing Telegram ids, unlinked members, orphaned replies/links, deleted-task check button.
- Failed & outbox — list and retry the failed updates.
- Impact — Army totals and member contributions for the current month, paginated.
- Export members CSV — confirm; super-admin private chat only; neutral filename; personal-data warning; formula-injection safe.
- Import — JSON/CSV/pasted rows; dry run; confirm; chunks; retry failed rows; undo by id.

Other admins only see sections their permission groups allow: `scores`, `members`, `tasks`, `data`, `settings`. Admin management is disabled if `SUPER_ADMIN_ID` is missing or invalid.

## What is logged

`activity_log` stores timestamp, actor id/role, kind, action/button name, outcome and reason. It never stores message text, link arguments, tokens or secrets. Every private command, callback and `/task` is logged, including silent and denied events; group message tracking is not logged. Logging failure is caught and never changes the response. System events: failed updates, daily digest, deleted-task check, activity pruning, import preview/apply/undo. Retention is `log_retention_days` (default 30), pruned in at most five batches of 200 per daily run.

`audit_log` keeps admin/settings changes with actor, action, target and before/after. Import items and batches hold ids, timestamps, links, state and counts only.

## Import pipeline

- Parse JSON/CSV/pasted rows; UTF-8 (with/without BOM), UTF-16LE and UTF-16BE documents are decoded.
- Dry run counts new, duplicate, invalid and skipped service/edited/deleted/no-link/topic rows, plus the UTC assumption.
- Confirm token is bound to the actor, expires after five minutes, applies once.
- Apply marks the batch running with a 90-second lease. The every-minute cron applies
  2 rows per tick for one claimed batch; manual Continue applies one chunk, Pause
  stops it and Cancel stops it permanently.
- Each item is idempotent and re-checks the chat+message id. Overlapping ticks are
  stopped by the lease; a crash resumes when the lease expires.
- Finished batches send one message to the super admin, deduped by batch id. Undo
  also runs over ticks in chunks of 10.
- Chunk size is 2 because a measured two-task chunk uses 22 D1 calls (about 8 per
  one-link task and 6 per reply), leaving margin under 50 after the cron outbox
  drain.
- Limits: 1 MB file, 500 rows per import. Larger files are rejected before download
  or parsing, with a message to split the export by date range in Telegram Desktop.
- A 100-row dry run and a 2-row auto tick stay inside the 50-query budget (tested).

## Edge cases handled

- Older schema without `admins`, `activity_log`, `import_batches`, `import_items` or `admin_confirms`: screens say “schema update pending”, logging is skipped, env admins still work.
- Older `failed_updates` without `created_at`: sync status reads `received_at`.
- Missing/invalid `SUPER_ADMIN_ID`: Admin management disabled; admins not silenced.
- Settings read failure: members silent, admins and super admin reply.
- Forged/replayed callbacks: gate and permission checks run server-side; confirm tokens are single-use and actor-bound.
- Admin removed mid-flow: bot-added admin record disappears; admin callbacks fail closed.
- Silence flip: stale queued direct replies are purged; group posts/admin alerts stay.
- Import: bad row, bad links, duplicate delivery, failed chunk, undo mid-way,
  encoding, oversize file, overlapping ticks, crash/lease expiry.

## Not handled / not verified

- Live D1 migration apply, triggers and batch limits.
- Real Telegram file download and real `sendDocument` for CSV.
- Actual Cloudflare 10 ms CPU on a 500-row import or a large impact/export.
- XLSX (intentionally dropped).
- Real Telegram delivery of every silent path after a deploy.
- A 500-row import may still be close to the free CPU budget; split if needed.

## Self-audit

- **Silent means silent on every path**: `tests/silent-gate.test.mjs` covers every role × switch combination on private replies, callbacks, throttles and group commands, plus break-glass, unreadable settings, missing policy and schema missing. Silent paths produce zero send/answer rows.
- **Tracking unaffected**: the same test proves a silent member still has tasks/replies/links stored and scored; only the reply is suppressed.
- **No secrets**: no token, secret or env value is printed by the bot, stored in activity/audit entries or added to the repo. Existing guard tests pass.
- **No real IDs/accounts**: `tests/no-real-accounts.test.mjs` passes; all fixtures use synthetic `user_a`, `setter`, `example.com` values.
- **No live D1 writes**: no `wrangler` command was run; migrations were applied only to in-memory test databases.
- **Logs hold no message text**: tests assert activity entries never contain a pasted URL or message body.
- **Tests**: 248 passed, 0 failed; CI green on `694b5f3`.

## Fixes after review

1. **Auto-continue**: Apply sets a lease and the cron continues running/undoing batches, with pause/cancel, crash resume and one finished message. Chunk size 2, measured 22 D1 calls.
2. **File cap**: 1 MB before download/parse, with a date-range split message.

## Open questions

- Confirm the free-plan CPU cost of a 500-row import and of a large impact/export on real D1.
- Decide whether `trial_mode` should ever do more than label; currently it is label-only by owner decision.
- The owner still applies migrations 0004/0005 through the agreed route; this branch does not.

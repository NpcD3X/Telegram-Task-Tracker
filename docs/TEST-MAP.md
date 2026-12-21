# Test map

Every numbered rule and every tunable setting points at a test. The test files run
the real SQL on `node:sqlite`; no database is mocked.

## Rules

| Rule | Tests |
| --- | --- |
| 1. Task detection, links, captions, edits, anonymous | `tests/webhook.test.mjs`: "a setter task...", "untracked topics...", "caption links...", "anonymous senders..."; `tests/importer.test.mjs`: "importing a synthetic..."; `tests/store.test.mjs`: "an edit that removes..." |
| 2. Exact host matching | `tests/links.test.mjs`: "host matching is exact...", the X/Telegram/Discord/short tables, "fuzz: parseLink..." |
| 3. Type recomputed on edit | `tests/duplicates.test.mjs`: "editing a task recomputes its type..."; `tests/webhook.test.mjs`: "edited reply that adds..." |
| 4. Direct reply and qualifying links | `tests/oracle-property.test.mjs`: 1,320 scenarios across three seeds; `tests/webhook.test.mjs`: "a direct reply counts..."; `tests/duplicates.test.mjs`: "CHAT tasks accept...", "profile-only and shortened...", "a reply with one duplicate..." |
| 5. Forum reply quirk | `tests/webhook.test.mjs`: "a direct reply counts; a reply to a reply and the topic root do not" |
| 6. Duplicates, canonical keys, first use, scope, override, edits, voids | `tests/oracle-property.test.mjs`: 1,320 scenarios across three seeds; `tests/duplicates.test.mjs` (first use, tie-break, out-of-order, edit add/remove, void/undo, override, own link, scope, Telegram/Discord collision) |
| 7. Eligibility and memberships | `tests/oracle-property.test.mjs`: random joins, moves, removals, re-adds and time edges; `tests/eligibility.test.mjs` (join/removal edges, move, same-day move, re-add, restore, overlap trigger, backdate); `tests/members.test.mjs` (relink, erase) |
| 8. Score, ranking, average, split | `tests/oracle-property.test.mjs`: every member, Army and range per scenario and report numbers; `tests/spec-examples.test.mjs` (worked examples, rounding, ranking, average); `tests/commands.test.mjs` (audit and split screens); `tests/report.test.mjs` (Army and total averages) |
| 9. Worked examples | `tests/spec-examples.test.mjs`: all six tests |
| Duplicate notice and later edit | `tests/webhook.test.mjs`: duplicate payload, no-notice cases, wrong type, burst, notice edit after fix and after void, reply-edit repair |
| Orphan replies | `tests/store.test.mjs`: orphan attach and 30-day purge; `tests/webhook.test.mjs`: orphan storage |
| Failures and retry | `tests/webhook-request.test.mjs`: invalid JSON, internal error, retry, idempotent replay, outbox errors |
| Storage and read budget | `tests/performance.test.mjs`: score, audit, unrecognised/unclassified, URL and purge plans; `tests/commands.test.mjs`: member throttle and 12-month cap |
| Member matching | `tests/members.test.mjs`; `tests/webhook.test.mjs`: "member linking happens..." |
| Bot behaviour and buttons | `tests/commands.test.mjs`: member home, `/outstanding` pages, throttle, range cap, admin screens, non-admin rejection, settings, void, manual, `/task`, status including last daily jobs, backup, cron, outbox, callback sizes; `tests/report.test.mjs`: `/report` numbers match `/score`, all five Armies, no-task Army, mid-join/removal/void, month/range/day/invalid, admin-only, message length; `tests/oracle-property.test.mjs`: report numbers match the oracle on 60 scenarios |
| Platform, webhook secret, idempotency | `tests/webhook-request.test.mjs` (secret, non-POST, duplicate updates); `tests/scaffold.test.mjs` (Node 22 SQLite, zero dependencies) |
| Security, admin-only | `tests/commands.test.mjs`: "non-admins cannot reach admin screens or callbacks"; `tests/webhook-request.test.mjs`: "the webhook rejects a wrong or missing secret"; `tests/silent-gate.test.mjs`: every role × switch × private/callback/group path, break-glass, unreadable settings, missing policy, schema missing, tracking unaffected; `tests/admin-mgmt.test.mjs`: permissions, locked env admins, forged callbacks, confirm expiry/double tap, SUPER_ADMIN_ID missing |
| Admin management and decisions | `tests/admin-mgmt.test.mjs`: sync status and older schema, diagnostics, switches, panic/restore, admin add/remove/permissions; `tests/admin-decisions.test.mjs`: trial label and silence purge (direct replies/callback answers only); `tests/admin-data.test.mjs`: data checks, failed/outbox, audit viewer, impact, CSV export |
| Activity log | `tests/activity-log.test.mjs`: every private command/callback, silent/denied/throttled, no message text, logging failure safe, views/filters/pagination, per-user and seven-day summary, bounded prune |
| Import pipeline | `tests/import-pipeline.test.mjs`: dry run counts and UTC assumption, dedupe, chunks, retry failed rows, undo, malformed rows, 20 MB and 500-row limits, JSON/CSV/pasted, encodings, schema missing, 100-row dry-run and 3-row auto-tick query budgets, leases, overlapping ticks, crash/resume, cron auto-continue and undo, one finished message |
| Deleted-task check | `tests/deleted-check.test.mjs`: classifier keeps only a whitelisted reason, flagged vs present vs unreadable, abort on 429/401/403/chat gone/network, cap of 30, button cap, digest message unchanged plus warning with exact Void buttons, no duplicate, `DELETED_CHECK=off`, Void button audits, `/checkdeleted` admin-only |
| Manual tasks, daily summary, table layout | `tests/manual-tasks.test.mjs`: link parsing, `/addtasks` (records, skips existing, failure reasons, per-message limit, admin only), the 18:00 UTC summary, aligned score columns, member side, no emoji in `src` |
| No real accounts | `tests/no-real-accounts.test.mjs`: no tracked `private/` or `local-data/` files, no real X/Twitter links (made-up handles only), no member roster rows |
| Parallel-run tools | `tests/importer.test.mjs`: import, verifier, parse lines, importer/webhook parity; `tests/members-sql.test.mjs`: bulk SQL matches `/addmember`, unknown-Army line errors, duplicate warnings, per-Army counts and verification query; `tests/members-sql.test.mjs`: private-path guard |

## Settings

| Setting | Test |
| --- | --- |
| `chat_messages_enabled` | `tests/chat-switch.test.mjs`: default on, group sends and edits suppressed when off, DMs/callbacks unaffected, suppressed rows are never sent later |
| `duplicate_notice_enabled` | `tests/webhook.test.mjs`: "no notice ... when notices are disabled"; the default-on duplicate test |
| `notify_wrong_type` | `tests/webhook.test.mjs`: "wrong-type notices only when the setting is on" |
| `profile_only_x_counts` | `tests/links.test.mjs`: "qualifying proof rules..."; `tests/duplicates.test.mjs`: "profile-only and shortened links obey their settings" |
| `bare_chat_link_counts` | `tests/links.test.mjs`: "qualifying proof rules..." |
| `shortened_links_count` | `tests/links.test.mjs`: "qualifying proof rules..."; `tests/duplicates.test.mjs`: "profile-only and shortened..." |
| `dedupe_scope` | `tests/duplicates.test.mjs`: "dedupe scope month compares only the same UTC month" |
| `army_average` | `tests/spec-examples.test.mjs`: "Army average supports mean of members and overall" |
| `task_own_link_counts` | `tests/duplicates.test.mjs`: "a task own link is not proof...", "a task own link removed..."; `tests/oracle-property.test.mjs` random setting combinations |
| `trial_mode` | `tests/admin-decisions.test.mjs`: `TRIAL` in `/status` and the digest header; no behavioural change |
| `silent_members`, `silent_admins`, `silent_everyone` | `tests/silent-gate.test.mjs`; `tests/admin-decisions.test.mjs`: queued direct replies/callback answers purged on a flip, group/admin alerts kept |
| `log_retention_days` | `tests/activity-log.test.mjs`: bounded daily prune and old rows only |
| Settings screen and audit | `tests/commands.test.mjs`: "the settings button...", "pressing a setting button for the current value..." |

## Worked examples

`tests/spec-examples.test.mjs` names each one: Bob 1/2 = 50.0%, Sally 1/1 = 100.0%,
the 41-eligible rounding fixture, and the half-up edge fixture.

## Audit fixes

- Oracle: 1,200 primary scenarios at seed `0xA11CE2026`, plus 60 each at
  `0x5EED5EED` and `0x1234ABCD` (1,320 total, three seeds in CI), two ranges, all
  five Armies, every member per scenario. The real SQL matched the in-memory
  oracle on every check; no scoring discrepancy was found. A second seed
  `0xBADC0DE` shuffles arrival order and doubles every update; scores are
  identical. The reviewer's eight seeds were also run at 500 scenarios each and
  passed after the tie fix.
- Fuzz: `tests/links.test.mjs` mutates 5,000 hostile inputs; parsing never throws.
- Replay: `tests/webhook.test.mjs` task and edit replay; `tests/duplicates.test.mjs`
  manual and override audit replay; `tests/webhook-request.test.mjs` retry.
- Boundary: `tests/eligibility.test.mjs` at 23:59:59 and 00:00:00 UTC.
- Burst: `tests/webhook.test.mjs`: five normal notices then one combined.
- Performance: `tests/performance.test.mjs` checks indexes and rejects base-table
  `SCAN`s; `/status` whole-table counts are documented as the deliberate exception.

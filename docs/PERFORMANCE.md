# Performance and free-plan budget

Read on **2026-12-16** from Cloudflare's documentation. Limits change; re-check
before relying on them.

## Current Cloudflare limits (free plan)

| Limit | Free plan | Source |
| --- | --- | --- |
| D1 rows read | 5,000,000 per day | https://developers.cloudflare.com/d1/platform/pricing/ |
| D1 rows written | 100,000 per day | https://developers.cloudflare.com/d1/platform/pricing/ |
| D1 database size | 500 MB | https://developers.cloudflare.com/d1/platform/limits/ |
| D1 storage per account | 5 GB | https://developers.cloudflare.com/d1/platform/limits/ |
| D1 queries per Worker invocation | 50 | https://developers.cloudflare.com/d1/platform/limits/ |
| Worker CPU per request | 10 ms | https://developers.cloudflare.com/workers/platform/limits/ |
| Worker CPU per cron trigger | 10 ms | https://developers.cloudflare.com/workers/platform/limits/ |
| Worker requests | 100,000 per day | https://developers.cloudflare.com/workers/platform/limits/ |
| Subrequests per invocation | 50 | https://developers.cloudflare.com/workers/platform/limits/ |
| Cron triggers per account | 5 | https://developers.cloudflare.com/workers/platform/limits/ |

The `/status` warning threshold is **350 MB**, which is 70% of the 500 MB free
database limit. Database size comes from D1's `meta.size_after`, documented at
https://developers.cloudflare.com/d1/worker-api/return-object/.

Telegram's "about 20 messages a minute per group" is the brief's operating
assumption. It is **not verified** in the Bot API page. The outbox is deliberately
slower than Telegram's published 30 messages/second bot-wide limit.

## Design that keeps reads bounded

- `tasks` has `idx_tasks_army_day (army_id, posted_day, ...)`. A month for one Army
  reads only that month's task rows.
- `memberships` has `idx_memberships_army_day` and `idx_memberships_member`. A score
  table probes only memberships overlapping the range.
- `links` has `idx_links_key_time (key, link_time, message_id, chat_id)`,
  `idx_links_message`, `idx_links_url` and `idx_links_kind`. The duplicate test is
  an indexed `NOT EXISTS` on the key, so it does not scan all history.
- Admin flag lists use `idx_tasks_type` for unrecognised tasks and `idx_links_kind`
  for replies with only unknown hosts. The purge uses `idx_replies_posted`.
- A pasted link search uses `idx_links_url` or `idx_links_key_time`.
- `replies` has `idx_replies_target (chat_id, reply_to_message_id, sender_user_id)`,
  so a task/member probe does not scan replies.
- Dedupe is computed at query time. No first-use table is maintained by writes, so
  out-of-order webhooks, edits and voids cannot leave it stale.
- Every query uses bound parameters. Settings are validated and expanded into
  static SQL fragments (0/1 and `all`/`month` only).
- Effects are applied in small batches. The outbox is drained with a small send
  budget, and admin screens use a handful of queries, staying under the 50 queries
  per invocation limit.
- Member commands are capped at 10 per UTC minute and 366 days per range, so a
  single member cannot repeatedly read years of rows.

## Query plans checked in tests

`tests/performance.test.mjs` runs `EXPLAIN QUERY PLAN` against the real schema for
the score table and member audit queries. It asserts the plans contain
`idx_tasks_army_day`, `idx_memberships_army_day` (or `idx_memberships_member`),
`idx_replies_target` and `idx_links_key_time`, and contain no
`SCAN tasks`, `SCAN memberships`, `SCAN links` or `SCAN replies`.

Representative score-table plan (SQLite 3 on Node 22):

```
SEARCH ms USING INDEX idx_memberships_army_day (army_id=? AND active_from_day<?)
SEARCH m USING INTEGER PRIMARY KEY (rowid=?)
SEARCH tasks USING INDEX idx_tasks_army_day (army_id=? AND posted_day>? AND posted_day<?)
CORRELATED SCALAR SUBQUERY
  SEARCH r USING INDEX idx_replies_target (chat_id=? AND reply_to_message_id=? AND sender_user_id=?)
  SEARCH x USING COVERING INDEX sqlite_autoindex_reply_exclusions_1 (chat_id=? AND message_id=?)
  SEARCH l USING INDEX idx_links_message (chat_id=? AND message_id=? AND origin=?)
  SEARCH own USING INDEX idx_links_message (chat_id=? AND message_id=? AND origin=?)
  SEARCH o USING COVERING INDEX sqlite_autoindex_duplicate_overrides_1 (...)
  SEARCH prior USING INDEX idx_links_key_time (key=?)
```

## Estimated rows read per screen

The estimates use a busy but small community: 5 Armies, 100 active members, 10
tasks per Army per day (about 1,500 tasks a month across all Armies), 2 replies per
task. Row counts are D1 `rows_read`, which counts rows scanned, not rows returned.

| Screen | Estimate | Why |
| --- | --- | --- |
| One Army, one month score table | 50,000–300,000 | ~300 tasks × ~30 members eligible, with index probes per pair |
| `/report`, all five Armies, one month | 5 × the score-table estimate plus five indexed counts; roughly 250,000–1,500,000 | five bounded score queries and `idx_tasks_army_day` counts |
| One member `/start` score and outstanding list | 2,000–15,000 | one member's memberships × that month's tasks |
| One member audit | 5,000–30,000 | one member × ~300 tasks plus reply/link probes |
| Duplicate notices list | under 5,000 | 100 notices plus their reply and link probes |
| Tasks today / this week | under 5,000 | one Army-day or week of tasks |
| `/status` | one count pass over the main tables | counts are the point of the screen; state reads are tiny |
| Cron outbox drain | under 10,000 | at most a small send budget plus D1 meta |
| Unrecognised tasks list | under 2,000 | `idx_tasks_type` and the Army join |
| Unclassified replies list | under 2,000 | `idx_links_kind` and reply rows |
| Member list page | under 500 | member rows plus one indexed latest-membership probe |
| Daily digest | under 1,000 | yesterday's tasks per Army |
| Backup | one pass over every table | deliberate full export; its read and CPU cost on a large database is **not verified** |

`/status` is the one screen that deliberately counts whole tables. A `COUNT(*)` is
  the point of the screen; it is a single admin command, not a per-message path, and
  its estimates are included above. Scoring, audit, tasks and list screens never
  scan all history.

A member who calls `/start` a few times a day is cheap. Even 100 member calls
(about 1.5 million rows) and 20 admin score screens at the high estimate
(6 million) can exceed 5 million reads in a day. That is why scores are not
recomputed for every chat message, only for member and admin commands, and why the
queries stay bounded to the requested month and Army. If a large community hits
the limit, the owner should use a narrower date range or move to Workers Paid; the
code has no paid-only features.

## Estimated rows written

Typical webhook messages:

| Update | Rows written |
| --- | --- |
| New task with 4 links | ~1 task + 4 links + audit-free = 5 |
| Task edit with one link added | ~1 task + 1 link update + 1 link insert = 3 |
| Reply with 2 links | ~1 reply + 2 links = 3 |
| Duplicate notice enqueued | ~1 notice + 1 outbox = 2 |
| Outbox send | ~1 outbox update + 1 notice update = 2 |

At 50 tracked messages an hour plus server replies, the free 100,000 writes/day is
far away. A weekly backup reads every table and queues one outbox row. Serialising
the whole JSON may exceed the 10 ms free CPU budget on a large database; that is a
**not verified** risk, not a measured production number.

## Storage

A task row is small (ids, one integer time, a type). A link row stores a canonical
key and URL. Five Armies at 10 tasks/day for a year is about 18,000 tasks; with two
replies each and two links each, total stored rows stay well under 200,000 and
roughly tens of MB. That is under 10% of 500 MB, so the 70% warning is a safety net,
not a daily concern. Old orphan replies are purged after 30 days and failed updates
after 14 days.

## CPU

Per webhook the work is: parse a JSON update, extract links (small strings), and a
few inserts. Scoring SQL is only run for commands, not for ordinary chat. The cron
does one dispatch and a small outbox batch. This targets the 10 ms free CPU budget;
it is a design target, not a measured production number.

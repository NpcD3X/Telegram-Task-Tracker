# Specification

This file is the source of truth for the bot. It is written from the owner's brief.
Each numbered rule has tests; [docs/PERFORMANCE.md](PERFORMANCE.md) covers the read
budget. Anything that could not be checked against a primary source is marked
**not verified**.

Status: the rules are complete; the implementation is being built in stacked pull
requests. If a later change touches a rule, this file changes with it.

## 1. Task

A **task** is a message from a **setter** (a Telegram user id in the setters list)
posted in a tracked Army topic that contains at least one link. The task belongs to
that topic's Army. Time is the message's own date (UTC). Do not parse "Task N" or a
date label in the text.

Links come from:

- the text,
- entities of type `url`,
- entities of type `text_link` (the hidden URL is the link, not the visible text),
- photo and document captions, and their caption entities.

Forwarded posts by a setter count. If the sender is anonymous (`sender_chat`, or the
anonymous-admin id) the sender cannot be identified: ignore the message and DM the
admins a warning. Edited task messages are re-read and the change is logged. Deleted
messages are invisible to bots: admins void tasks manually.

Implementation notes:

- The anonymous-admin id is Telegram's `GroupAnonymousBot`, id `1087968824`. A
  message with `sender_chat` set, or with that sender id, is anonymous.
- Visible text inside a `text_link` entity is not scanned separately; only the
  entity's hidden URL is used. URL entities are authoritative for their span and
  the text outside entity spans is scanned for URLs.
- An edited message that leaves no link keeps its task row with type
  `unrecognised`, is flagged for admins, and counts as a task for eligibility. An
  edited non-task message that now has a link and a setter becomes a task.
- Task messages are stored with the chat id, message id, topic id, setter id, time,
  links and type. No message text is stored.
- If a setter's message is both a candidate task and a reply to a task, the task
  reading wins. Setter posts are announcements, not completions.
- Message links for a private supergroup use `https://t.me/c/<internal id>/...`.
  The exact forum-topic form of that link is **not verified**; members of the group
  can open it either way.

## 2. Host matching

Parse every URL with the WHATWG URL parser and match the hostname **exactly**
against allowlists. No substring or `endsWith` tricks: `x.com.evil.com`, `notx.com`
and `x.com@evil.com` must not match.

X hosts: `x.com`, `twitter.com`, `mobile.twitter.com`, all `www.` variants,
`fxtwitter.com`, `vxtwitter.com`, `fixupx.com`.

CHAT hosts: `t.me`, `telegram.me`, `telegram.dog`, `discord.com` (only
`/channels/`), `discordapp.com`, `ptb.discord.com`, `canary.discord.com`,
`discord.gg`.

Anything else on a task is still recorded, typed `unrecognised`, and flagged for
admin review.

Implementation notes:

- The hostname is lower-cased and one trailing dot is removed before the exact set
  lookup. User info, port, path tricks and punycode never match unless the parsed
  host is in the set.
- A `discord.com`/`discordapp.com` link with a path that does not start
  `/channels/` is not a CHAT link; it is recorded as unrecognised.
- A task is `X` only when every link is an X link, `CHAT` only when every link is a
  Telegram or Discord link, and `unrecognised` when the links are mixed or any link
  is unknown. See rule 3.

## 3. Task type

`X` if its links are X hosts; `CHAT` if Telegram or Discord. Type is recomputed when
a task is edited.

## 4. Completion

A member replies **directly** to the task message. A reply to a reply does not
count. A reply counts if it contains at least one qualifying link that is not a
duplicate.

- X task: needs an X status link (`x.com/<user>/status/<id>`, `/i/status/<id>`,
  `/i/web/status/<id>`, with or without `/photo/1` or other suffixes).
- CHAT task: needs a Telegram message link or a Discord message link; either kind
  counts on a CHAT task.
- Not qualifying: profile-only X links (no `/status/`), bare Telegram chat links
  with no message number, invite links, shortened links (`t.co`, `bit.ly`, ...),
  links to any other host, and a link that is the same as a link inside the task
  itself.
- The wrong kind of link (for example a Telegram link on an X task) does not count.

A member may reply several times; a task counts once. Edited replies are re-read.
The strictness choices are settings (see [Tunable settings](#tunable-settings)).

Implementation notes:

- "Either kind counts on a CHAT task" means a Telegram message link or a Discord
  message link each count on a CHAT task. The explicit example wins for X tasks: a
  Telegram or Discord link on an X task is the wrong kind and does not count.
- A reply is qualifying by kind before duplicate checking. A duplicate reply is a
  reply whose every qualifying link has an earlier use.
- Own-link-as-proof: when `task_own_link_counts` is `false` (default), a reply link
  whose key equals any link in its task is not qualifying, and it is not treated as
  a duplicate (no duplicate notice). When the setting is `true`, the task's own
  links are ignored as prior uses for replies to that task, so the same link can
  prove that task.
- When `profile_only_x_counts` is `true`, a profile-only X link is accepted as an X
  task proof (its canonical key is the lower-cased X username). When
  `bare_chat_link_counts` is `true`, a bare Telegram chat link is accepted as a
  CHAT task proof (canonical key is the lower-cased chat name). Neither is
  recommended.
- When `shortened_links_count` is `true`, a known shortened link is accepted as a
  proof for either task type, keyed by its lower-cased host and path. The bot does
  not resolve shortened links. This exists only to mimic an older bot and is not
  recommended.
- A task that remains `unrecognised` cannot be completed by a reply; it has no
  expected proof kind. It is listed for admins. An admin manual completion can still
  count it.

## 5. Telegram quirk

In forum topics a plain post's `reply_to_message` sometimes points at the topic's
first service message (its `message_id` equals `message_thread_id`). Only a reply
whose target is a stored task message is a completion.

Verification: the Bot API documents `reply_to_message` as "For replies in the same
chat and message thread, the original message" and does not document the
forum-topic-to-service-message behaviour. The quirk is **not verified** against
the Bot API docs. It does not matter here: the implementation never relies on
`message_thread_id` alone and only counts a reply when `reply_to_message_id` equals
a stored active task's message id in the same chat.

## 6. Duplicates

Canonical link key:

- X: the status id only. Ignore username, host, query string, trailing slash and
  case.
- Telegram: lower-cased chat name or private chat id + message id. Handle
  `t.me/name/id`, `t.me/name/topic/id`, `t.me/c/chat/id`,
  `t.me/c/chat/topic/id`, `?single`, `?comment`, `?thread`, `telegram.me` and
  `telegram.dog`.
- Discord: guild id / channel id / message id.

The first use by time counts, with message id as the tie-break, across ALL members
and ALL tasks. Scope is a setting, default all history. A later use is flagged and
does not count, even for another member. A reply counts if at least one of its links
is new.

The time of a link is the message date for links in the original message, and the
edit date for a link added by an edit. A link removed by an edit no longer counts as
used. Replies to a voided task do not use up links.

Compute this at query time from stored data, never at insert time, because webhooks
arrive out of order. An admin can override a flag with a reason; the override
affects only that reply.

Implementation notes:

- `dedupe_scope` values: `all` (default) uses all history; `month` compares only
  uses in the same UTC calendar month as the link being tested.
- Tie-break order is `(link_time, message_id)`. Within one message a canonical key
  is stored once.
- A task's link is a prior use only while the task is not voided. A reply's link is
  a prior use only while the reply's target task is not voided.
- Edits keep the original link time for links that were already present, and use
  the edit date for newly added links.
- Admin duplicate overrides live in their own table and apply to one reply message.

## 7. Eligibility

Eligibility uses dated membership rows: `(member, army, active_from_day,
active_to_day)`. A member is eligible for tasks of the Army they belonged to on the
day each task was posted (UTC day, join day inclusive).

Removal: tasks on or after the removal day are not eligible. An Army move closes one
row and opens another; past tasks keep the old Army. Re-adding opens a new row. No
overlapping rows. History is never deleted by a removal. An admin may backdate a join
day; log it.

Implementation notes:

- `active_from_day` and `active_to_day` are ISO `YYYY-MM-DD` UTC days. Membership
  covers `[active_from_day, active_to_day)`: the join day is included, the removal
  day is excluded. A null `active_to_day` means still active.
- A move/removal writes `active_to_day` on the open row and, for a move, inserts a
  new open row from the same day. Database triggers reject overlapping rows.
- Restore clears the `active_to_day` of the latest row, if that would not overlap.
- Erase is different from remove: erase permanently deletes a member's personal data
  (member row, membership rows, their replies, notices, queued DMs and failed updates
  that name them) and writes an audit entry that names only the now-deleted internal
  member id, not a username. A setter role is separate: remove it with
  `/setters remove`, and task rows keep the setter id for provenance.

## 8. Score

`SCORE = counted / eligible` for a month or any date range, for example
`38/41 (92.7%)`, one decimal, round half up. Zero eligible shows `no tasks`.

Ranking: percent descending, counted descending, username. Army average is the mean
of the members' percentages (setting). The member audit view also shows the X vs
CHAT split. No bonus points, no reward export, no wallets.

Implementation notes:

- A member's own score across a range sums all tasks they were eligible for under
  any Army membership in that range. A per-Army table only includes tasks of that
  Army.
- Members with zero eligible tasks show `no tasks` and are excluded from
  `mean_of_members`; `overall` instead divides total counted by total eligible.
- Percentages use integer arithmetic, so 38/41 is exactly 92.7 and never a binary
  floating-point surprise. See rule 9.
- A task counts once for a member even with several qualifying replies. Manual
  completions count like a qualifying reply.

## 9. Worked examples

These are tests.

- Bob, in the Army all month, has 2 eligible tasks and completes 1: 50.0%.
- Sally joined on the 15th. The month had 10 tasks and 1 was posted on the 15th. She
  completes it: 1/1 = 100.0%.
- Rounding fixture (numbers only): of 41 eligible, counts 41, 40, 39, 38, 37, 36,
  35, 34, 33 give 100.0, 97.6, 95.1, 92.7, 90.2, 87.8, 85.4, 82.9, 80.5.

## Duplicate notice

This replaces any reaction feature. There are no reactions at all.

When a reply from a known member (linked, with an eligible membership) would count
except that EVERY qualifying link in it is a duplicate, the bot sends ONE short reply
to that message in the same topic (`reply_parameters` + `message_thread_id`):

> ⚠️ Duplicate link: this link was already used earlier, so this reply does not
> count. Reply to the task again with a new link.

Never name or hint at who used it first.

No notice for:

- replies with no qualifying link,
- wrong link kind (setting `notify_wrong_type`, default `false`),
- tasks already completed,
- non-members,
- edits that do not change the status.

If the status later changes (an edit fixes it, or an admin voids or overrides the
earlier use), EDIT the bot's own notice (`editMessageText`) to
`✅ Updated: this reply now counts` instead of posting a new message.

Keep a notices table (reply message id, notice message id, status). Setting
`duplicate_notice_enabled`, default `true`; it should be `false` during the parallel
run with the old bot.

Master switch `chat_messages_enabled` (default `true`): when `false`, the outbox drain
marks every queued message to a group or topic (negative chat id) as finished without
sending it, so nothing is sent later when the switch is turned back on. Direct messages
to admins and setters, backups and callback answers are not affected. Tracking continues.

Telegram allows about 20 messages a minute per group. Send through an outbox table
drained by the cron (about 1 per second), obey 429 `Retry-After`, never drop a
notice silently, and cap bursts: if a member triggers more than 5 notices within a
minute, send one combined notice.

Implementation notes:

- Wrong-kind notices, when enabled, use:
  `⚠️ Wrong link type: this task needs a different kind of link, so this reply does
  not count.` A short-link notice is not posted; only the strictness settings change
  qualification.
- A combined notice replies to the latest duplicate message and says:
  `⚠️ Duplicate links: these links were already used earlier, so these replies do
  not count. Reply to the task again with a new link.` It is one message for the
  burst. The suppressed rows are marked `combined` in the notices table.
- A notice is only edited to `✅ Updated: this reply now counts`. If a reply stops
  being qualifying without becoming counted (for example its link is removed), the
  old notice is left in place and the case is recoverable from stored data; this is
  a documented limitation, not a second notice.

## Orphan replies

A reply that contains a classified link but replies to an unknown message is stored
(user id, message id, reply target id, links, time) for 30 days, then purged. When a
missed task is added later (by `/task` or a manual add), matching orphan replies
attach automatically.

Implementation notes: a "classified link" is any X, Telegram or Discord link,
including profile-only, bare-chat, invite and shortened links. Other hosts are not
orphan material. Attaching checks the target chat/message id and does not create a
new reply row.

## Failures

Never lose an update silently. On an internal error, save the raw update in a
`failed_updates` table (kept 14 days; the only place raw text is stored), reply 200
so Telegram does not retry forever, DM the admins, and give admins a "retry failed"
button that replays them (all writes are idempotent).

A daily check calls `getWebhookInfo` and DMs the admins if `last_error` or pending
updates exist. `/status` shows last update time, last cron run, counts, webhook
state, database size (D1 query meta) and warns admins at 70% of the free storage
limit. The current free D1 database limit is 500 MB, so the warning threshold is
350 MB; see [docs/PERFORMANCE.md](PERFORMANCE.md) for the cited limit.

## Data minimisation

Store only: tasks (chat id, message id, topic id, setter id, time, links, type),
replies to tasks (message id, sender user id, time, links), orphan replies, notices
(ids only), memberships and members (Telegram user id, Telegram username, X username
for reference only), audit log, failed updates.

Never store message text otherwise, nothing else from the chat, nothing about people
who only chat. Admin ids, setter ids, the bot token and the webhook secret are
Cloudflare secrets or settings, never in the repository.

An admin "erase member" function permanently deletes a member's personal data,
separate from "remove from tracking".

The outbox stores the bot's own outgoing messages, not a transcript of the chat.
Sent outbox rows are deleted after seven days. Raw failed-update text is deleted
after 14 days.

## Storage and read budget

Text is small, but the free plan limits rows read per day, and the duplicate check
looks at all history. The schema and queries are designed so a score table or audit
for one Army and one month reads only that month's rows plus index probes (an index
on link key + time + message id, and "no earlier row with this key" as an indexed
`NOT EXISTS`), not a scan of all history.

EXPLAIN QUERY PLAN checks for the main queries are in the tests. Estimated rows read
per admin screen are in [docs/PERFORMANCE.md](PERFORMANCE.md). Queries are batched to
stay within the per-invocation D1 query limit, and CPU work per request stays tiny
(about 10 ms on the free plan): scoring and dedupe are in SQL. Current Cloudflare
free limits are cited in PERFORMANCE.md. No first-use table is used; first use is an
indexed `NOT EXISTS` over stored links, so it stays correct under out-of-order
updates, edits and voids.

## Member matching

Replies are stored by Telegram user id whether or not the person is registered yet.
Admins add members by @username (bulk, one per line, optional X username) or by
numeric id (for members with no username), choose the Army and the join day (default
today).

When the bot sees a message from, or a `/start` in DM from, a user whose username
matches a pending member, it links the id. A linked member's changed username is
updated on sight. `/myid` in DM shows a user their id. Admin lists "unlinked
members". Admin can re-link a member to a new id, edit Army / X username / join day,
remove (sets the removal day; the admin does this when someone leaves) and restore.

Optional, low priority and **not verified**: if Telegram delivers
`left_chat_member` service messages, DM the admins
`<member> left the group, remove from tracking?` with a button.

## Bot behaviour

Private chat, inline buttons, "Army" not "group", HTML parse mode with ALL dynamic
text escaped.

**Member:** `/start` shows their score for this month and outstanding tasks
(eligible, not counted) with a link to each task message; month or range.

**Admin** (ADMIN_IDS only; everyone else ignored; every button press re-checks the
clicker): member add/remove/edit/list/re-link/erase; score table per Army for a month
or range; "missed tasks" for members below a chosen percentage (presets 70/85/90 and
custom); member audit view listing every eligible task as done/missed with link, time
and flag reason; tasks today / this week per Army with every task link and a Remove
(void) button on each, or paste a link to remove it (if it matches several tasks, show
a choice), plus Undo; add a missed task by replying `/task` to the setter's message in
the topic (setters and admins only); manual completion add/remove with a reason;
flagged duplicates list with override; unrecognised tasks and "replies with links we
could not classify" lists; settings screen for the tunable settings; `/status`;
`/backup` sends the whole database as a JSON file to the admin (also weekly by cron);
`/report [range]` sends one live summary message for all five Armies in seed order
(Global, Vietnamese, Persian, Turkish, Russian).

Admin management adds a `/admin` menu and an **Admin management** button on `/start`
and `/menu`: sync status, diagnostics, switches, panic/restore, admin list, audit
log, activity log, data checks, failed/outbox, impact, CSV export and import. The
super admin sees everything; other admins see only their permission groups
(`scores`, `members`, `tasks`, `data`, `settings`). Admin management itself is
disabled when `SUPER_ADMIN_ID` is missing or invalid. Sync status is up to date when
failed updates are 0, unsent outbox rows are 0, there is no webhook error in the last
hour and the additive admin/import schema is present. A silence flip drops queued
unsent direct replies and callback answers for the newly silenced roles, never group
posts or admin alerts.

`/report` is manual only: no cron, no automatic send, no file. Its default period is
this month so far. The argument is the same parser as `/score` (month, day, or
start..end) and is validated. For each Army it shows the non-voided task count with
the X and Chat split (unrecognised tasks are in the total but neither bracket), the
number of members with at least one eligible task, and the Army average under the
`army_average` setting. An Army with no tasks shows 0/0/`no tasks`. The total score
average is the mean of every tracked member's percentage, counting a member once per
Army they are tracked in; one decimal, round half up, `no tasks` when empty. The
message must fit one Telegram message; five Armies fit. The report uses
`getScoreRows`/`getArmyTaskCounts`, not a second scoring implementation.

Every void, add, override, removal and erase is written to an append-only audit log
(who, what, when, reason). Scores update immediately because they are always
calculated from stored data, never kept as counters.

**Setters and admins:** one private message a day at 18:00 UTC lists every task
recorded in the last 24 hours (Army, type, posted time UTC, link). Nothing is sent
when no task was recorded. There is no per-task message. A bot cannot start a chat,
so each setter must press Start once; this is documented.

**Cron:** one cron trigger (every minute; the free plan allows 5 cron triggers per
account, verified in the Cloudflare docs). The dispatcher runs: outbox drain every
minute, daily 00:05 UTC digest of yesterday's task count per Army to the admins (followed by a deleted-task check: yesterday's non-voided tasks are probed with `editMessageReplyMarkup`, at most 30, one per 1.1 s; tasks whose message is gone are listed in a second admin message with Void buttons, never voided automatically; `DELETED_CHECK=off` disables it; `/checkdeleted` runs it on demand), daily 18:00 UTC summary of tasks recorded in the last 24 hours to setters and admins,
daily health check, weekly backup.

Large lists are paginated (4096 character message limit, 64 byte `callback_data`
limit). Tables are `<pre>` blocks of fixed width.

The bot needs permission to post in the topics for the notices; document it.

Implementation notes:

- The free plan allows 5 cron triggers per account, so one trigger is well within
  the limit. The cron dispatcher is time-based inside that one trigger.
- Messages are queued in an outbox and sent from the cron, roughly one per second,
  with no real sleeping in tests. A cron run sends at most 10 outbox rows; the rest
  wait for the next minute. That stays under the free 50-subrequest limit.
- `/backup` queues a whole-database JSON document; the next cron run sends it, so
  it can take up to a minute. The weekly cron queues it to the first admin.
- Bulk member add accepts at most 8 lines per command, to keep the invocation
  under the free D1 query limit. Send another command for the rest.
- "This week" in `/tasks` means Monday 00:00 UTC through today.
- Admin output is paginated with an optional page argument: score, audit, tasks,
  member list. Other long lists are capped and say so.
- Member commands are throttled to 10 per user per UTC minute through a small D1
  counter (`command_usage`). A member's date range is capped at 366 days, so a
  single `/score`/`/outstanding` cannot read years of rows.
- `/status` shows the last update, last cron run, last digest, last health check and
  last backup.
- `/report` is admin-private only, uses the same score rows as `/score`, and builds
  five bounded Army queries plus five indexed task-count probes. It does not scan
  all history.
- Erase deletes the member's stored rows and queued DMs, but it cannot delete a
  backup that was already sent to an admin.
- An admin override can be given with `/override <reply-link> [reason]` or the
  Override button on the duplicate list.
- If Telegram sends `left_chat_member`, the admins get a warning with a Remove
  from tracking button. Delivery of that service message is **not verified**.

## Admin management, activity log and import

- **Confirm tokens** are bound to the actor, expire after five minutes and apply
  once. Admin and settings changes write `audit_log` with actor, action, target and
  before/after. The super admin and env bootstrap admins are locked against removal
  or demotion through the bot.
- **Activity log** (`activity_log`) stores timestamp, actor id/role, kind
  (`member_command`, `member_button`, `admin_command`, `admin_button`,
  `admin_change`, `denied`, `system`), action/button name, outcome (`replied`,
  `silent`, `throttled`, `denied`, `error`) and reason. It never stores message text
  or link arguments. Every private command and callback is logged, including silent
  and denied ones. Group message tracking is not logged. Logging failure never
  changes the response. Retention is `log_retention_days` (default 30), pruned in
  bounded daily batches.
- **Import** (`import_batches`, `import_items`, migration 0005) accepts Telegram
  Desktop JSON, CSV and pasted rows. It parses, shows a dry run (new, duplicate,
  invalid, skipped service/edited/deleted/no-link/topic, total and the UTC
  assumption), asks for a confirm token, dedupes by chat+message id, applies in
  small idempotent chunks, retries failed rows and undoes by import id. Apply sets
  the batch running with a 90-second lease; the every-minute cron applies 2 rows per
  tick (one batch per tick) and sends one finished message, while Continue now is a
  manual fallback and Pause/Cancel stop the run. The measured worst case is 22 D1 calls for a two-task chunk, about 8
  per one-link task and 6 per reply, so 2 rows leave margin under the
  50-query invocation limit after the cron's outbox drain. Files over 1 MB and
  imports over 500 rows are refused; split a large export by date range. XLSX is not
  supported and adds no dependency. Import and activity entries hold ids, counts and
  state only, never message text.
- **Admin switches**: `trial_mode` is a label only (`TRIAL` in `/status` and the
  digest header). `chat_messages_enabled` stays the group master switch.
  `silent_members`, `silent_admins` and `silent_everyone` control the gate; panic
  sets all three and restore clears them.

## Platform

Cloudflare Worker with the Telegram webhook (check
`X-Telegram-Bot-Api-Secret-Token`, reject anything else). `allowed_updates`:
`message`, `edited_message`, `callback_query` (add `chat_member` or left-member
updates only if verified useful).

Respond fast; every write is idempotent (unique on chat id + message id). D1
migrations in `migrations/` are additive (`CREATE ... IF NOT EXISTS`, no drops or
renames). The owner applies reviewed migrations through the agreed schema route;
never run a live migration from an agent session. `wrangler.toml` has placeholders
only (no database id, no account id). Zero runtime dependencies unless the owner
approves one. Tests run the REAL SQL, with the real migrations, on SQLite
(`node:sqlite`, Node 22; the module is marked experimental by Node 22 and that is
noted here), never mocks of the database.

## Security

Roles are `super_admin` (env `SUPER_ADMIN_ID`), `admin` (env `ADMIN_IDS` bootstrap
plus bot-added admins), `member` and `other`. One explicit `ctx.policy` is built at
the webhook boundary and threaded through `processUpdate`, `handlePrivateCommand`,
`handleCallback` and `handleGroupTaskCommand`; every direct reply, callback answer,
throttle reply and group-command reply passes the same gate. No unauthenticated
path. No secret in logs or errors. Parameterised SQL only; escape all output. Log
ids and role only, never member names or message text.

`FORCE_REPLIES=1` overrides all silence switches. If `SUPER_ADMIN_ID` is missing or
invalid, Admin management is disabled and admins are never silenced. If settings
cannot be read, members stay silent while admins and the super admin still reply.
The super admin is never silenced.

## Tunable settings

Stored settings with defaults. They exist so the owner can match the old bot during
the parallel run.

| Setting | Default | Values |
| --- | --- | --- |
| `chat_messages_enabled` | `true` | `true`, `false` |
| `duplicate_notice_enabled` | `true` | `true`, `false` |
| `notify_wrong_type` | `false` | `true`, `false` |
| `profile_only_x_counts` | `false` | `true`, `false` |
| `bare_chat_link_counts` | `false` | `true`, `false` |
| `shortened_links_count` | `false` | `true`, `false` |
| `dedupe_scope` | `all` | `all`, `month` |
| `army_average` | `mean_of_members` | `mean_of_members`, `overall` |
| `task_own_link_counts` | `false` | `true`, `false` |
| `trial_mode` | `false` | `true`, `false`; label only (`TRIAL` in `/status` and digest) |
| `silent_members` | `true` | `true`, `false` |
| `silent_admins` | `false` | `true`, `false` |
| `silent_everyone` | `false` | `true`, `false` |
| `log_retention_days` | `30` | `7`, `14`, `30`, `60`, `90` |

## Verification notes

- `node:sqlite` is available in Node 22.24.0 and still emits an experimental
  warning. Verified locally on 2026-12-16.
- The Bot API's `reply_to_message` wording is quoted above from the Bot API Message
  type page. The forum-topic service-message quirk is **not verified** there.
- Cloudflare limits are cited in [docs/PERFORMANCE.md](PERFORMANCE.md), read on
  2026-12-16.
- `left_chat_member` delivery for every leave is **not verified**.
- Telegram's "about 20 messages a minute per group" is the brief's operating
  assumption; Telegram publishes a 30 messages/second bot broadcast limit, not a
  per-group 20/minute figure in the Bot API page. Treated as **not verified** and
  handled conservatively by the outbox.
- Whole-database backup reads and JSON serialisation can exceed the free CPU budget
  on a large database. That cost is **not verified**.
- The daily cron jobs run on exact UTC minutes (00:05, 00:10, 00:30, 03:00, 18:00). If
  Cloudflare skips that minute, the job waits for the next day; this is a known
  limitation.

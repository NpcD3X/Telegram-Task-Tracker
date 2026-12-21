# Telegram Task Tracker

A Telegram bot that tracks tasks in a supergroup, one topic per region, and shows each member their completion rate and outstanding tasks.

## About this project

This is a personal project, built and run by one person for their own community. It runs on Cloudflare Workers with a D1 database on the free plan, which
is the only setup that is built and tested. It is shared as-is under the MIT
licence: fork it, change it, host it however you like, or take parts of it. It is
not an official product of any company or project, there is no support or roadmap,
and issues or pull requests may not get a reply. Use it at your own risk.

## Hosting

Only Cloudflare Workers + D1 is supported and tested. The scoring logic is plain
SQLite, so porting it to another host should be possible, but that is up to you.

## What it does

- Watches a Telegram forum supergroup. Each tracked topic is an **Army** (a team).
- Records a task when a **setter** posts a message with at least one link in a
  tracked topic.
- Counts a member's **direct reply** to that task when the reply contains a new,
  qualifying X, Telegram or Discord message link.
- Computes scores from stored rows every time a screen is opened. There are no
  score counters to drift.
- Sends a short duplicate warning in the topic, through a rate-limited outbox.
- Gives members `/start`, `/score` and `/myid`, and gives admins member, score,
  audit, void, override, settings, status and backup screens in private chat.
- Runs one cron trigger every minute for the outbox, a daily digest and health
  check, a weekly backup, and daily cleanup.

No reactions, cards, wallets, bonus points or reward exports.

## The rules in one page

The full source of truth is [docs/SPEC.md](docs/SPEC.md). This is the short version.

### Vocabulary

- **Army** — one topic of the supergroup, one team. The five seeded names are
  Global, Vietnamese, Persian, Turkish and Russian. The topic-to-Army mapping is stored
  in the database and editable by admins; it is not hard-coded.
- **Setter** — a Telegram user id in the setters table. A setter message with a link
  in a tracked topic is a task.
- **Task** — a setter post with at least one link. The time is the message's own UTC
  date. The text is only read for links; "Task 1" and date labels in the text are
  ignored.
- **Member** — a person with a linked Telegram id and dated Army membership.
- **Completion** — a direct reply from that member to the task message, containing a
  new qualifying link.

### What counts as a task

Links are read from the text, Telegram `url` entities, hidden `text_link` URLs, and
photo/document captions and their entities. Forwarded posts by a setter count.

An anonymous sender (`sender_chat` or the anonymous-admin id) is ignored and the
admins get a warning, because the sender cannot be identified. Deleted messages are
invisible to bots; an admin voids a deleted task manually.

A task with only X links is type **X**; only Telegram or Discord links is **CHAT**;
mixed or unknown hosts are **unrecognised** and flagged for admins. The type is
recomputed on edit.

### Host matching

Every URL is parsed with the WHATWG parser and the hostname is matched exactly. No
suffix or substring matching. `x.com.evil.com`, `notx.com` and `x.com@evil.com` do
not match.

- X: `x.com`, `twitter.com`, `mobile.twitter.com`, their `www.` forms,
  `fxtwitter.com`, `vxtwitter.com`, `fixupx.com`.
- CHAT: `t.me`, `telegram.me`, `telegram.dog`, `discord.com` with `/channels/`,
  `discordapp.com`, `ptb.discord.com`, `canary.discord.com`, `discord.gg`.
- Anything else is recorded on a task as unrecognised, for admin review.

### What counts as a completion

- An X task needs an X **status** link: `x.com/<user>/status/<id>`,
  `/i/status/<id>` or `/i/web/status/<id>`, with or without `/photo/1` or another
  suffix.
- A CHAT task needs a Telegram **message** link or a Discord **message** link.
- A Telegram or Discord link on an X task is the wrong kind and does not count.
- Profile-only X links, bare Telegram chat links with no message number, invite
  links, shortened links and links to other hosts do not count by default.
- A reply link that is the same as a link inside the task does not count by default.
- A reply cannot complete an `unrecognised` task; an admin manual completion can.
- A reply to a reply does not count. Only a reply whose target is a stored task
  message is a completion.

Some of those strictness choices are settings; see below.

### Duplicates

Links are canonicalised before comparison:

- X: the status id only. Username, host, query string, case and trailing slash are
  ignored.
- Telegram: lower-cased chat name (or private chat id) plus message id, including
  `t.me/name/id`, `t.me/name/topic/id`, `t.me/c/chat/id`,
  `t.me/c/chat/topic/id`, `?single`, `?comment`, `?thread`, `telegram.me` and
  `telegram.dog`.
- Discord: guild id / channel id / message id.

The first use by time wins, with message id as the tie-break, across all members and
all tasks. A later use is flagged and does not count, even for another member. A
reply counts if at least one of its links is new. The check is computed at query
time, so out-of-order webhooks, edits and voids stay correct.

A link removed by an edit stops counting as used. Replies to a voided task do not use
up links. An admin can override a flag with a reason; the override affects only that
reply.

### Eligibility

Membership rows are dated: `(member, Army, active_from_day, active_to_day)`. The join
day is included; the removal day is excluded. A member is eligible for tasks of the
Army they belonged to on the task's UTC day.

An Army move closes one row and opens another, so past tasks keep the old Army.
Re-adding opens a new row. History is never deleted by a removal. The database
rejects overlapping rows. An admin can backdate a join day; that is logged.

### Score

`counted / eligible` for a month or any date range, one decimal, round half up:

```
38/41 (92.7%)
```

Zero eligible shows `no tasks`. Ranking is percentage descending, then counted
descending, then username. The Army average is the mean of member percentages by
default. The member audit also shows the X vs CHAT split. There is no bonus.

Worked examples used as tests:

- Bob is in the Army all month, has 2 eligible tasks and completes 1: `1/2 (50.0%)`.
- Sally joined on the 15th. The month had 10 tasks and 1 was posted on the 15th; she
  completes it: `1/1 (100.0%)`.
- Of 41 eligible, counts 41, 40, 39, 38, 37, 36, 35, 34, 33 give 100.0, 97.6, 95.1,
  92.7, 90.2, 87.8, 85.4, 82.9 and 80.5 percent.

### Tunable settings

These exist so the owner can match an older bot during a parallel run. Change them
in `/settings`; every button re-checks that the clicker is an admin.

| Setting | Default | What it does |
| --- | --- | --- |
| `chat_messages_enabled` | `true` | Master switch. `false` = the bot sends nothing to any group or topic (DMs to admins and setters still work) |
| `duplicate_notice_enabled` | `true` | Send the duplicate-link warning at all |
| `notify_wrong_type` | `false` | Warn on a reply with a link of the wrong kind |
| `profile_only_x_counts` | `false` | Accept an X profile link as an X-task proof |
| `bare_chat_link_counts` | `false` | Accept a Telegram chat link with no message number |
| `shortened_links_count` | `false` | Accept t.co/bit.ly-style links (never resolved) |
| `dedupe_scope` | `all` | Compare against all history, or only the same UTC month |
| `army_average` | `mean_of_members` | Mean of members with tasks, or total counted/eligible |
| `task_own_link_counts` | `false` | Let the task's own link prove that task |
| `trial_mode` | `false` | Label only: `TRIAL` in `/status` and the daily digest header |
| `silent_members` | `true` | Members get no reply at all; tracking continues |
| `silent_admins` | `false` | Admins get no reply; the super admin is never silenced |
| `silent_everyone` | `false` | Nobody except the super admin gets a reply |
| `log_retention_days` | `30` | Activity-log retention: 7, 14, 30, 60 or 90 days |

## Setup

You need a Telegram bot, a Cloudflare account on the free plan, and Node 22 to run
the tests. The runtime has zero npm dependencies.

### 1. Create the bot with BotFather

1. Open BotFather in Telegram, send `/newbot`, choose a name and a username that
   ends in `bot`. Keep the token private.
2. Send `/setprivacy`, choose the bot, and select **Disable**. A bot with privacy
   mode on only sees commands and replies addressed to it, not ordinary setter
   posts.
3. Remove the bot from the group and add it again after changing privacy mode.
   Telegram says a privacy change applies after re-adding; this behaviour is **not
   verified** in this repository.
4. Add the bot to the forum supergroup and make sure it can send messages in the
   Army topics. The simplest is to promote it to administrator with permission to
   post messages. Without that permission the duplicate notice is kept in the outbox
   and Telegram returns 403; the task data itself still works.
5. Each setter must open a private chat with the bot and press Start once. A bot
   cannot start a private chat by itself, so the daily task summary cannot be
   delivered until the setter has pressed Start. This is a Telegram rule, not a bot
   bug.

### 2. Create the D1 database

```bash
npx wrangler d1 create telegram-task-tracker
```

Copy the returned `database_id` into `wrangler.toml`, replacing
`REPLACE_WITH_YOUR_D1_DATABASE_ID`. Do not commit an account id, database id, token,
webhook secret or admin id. The repository only has placeholders.

The schema is applied by the owner through the agreed review route. **Never run
`wrangler d1 migrations apply ... --remote` against the live database yourself.**
The migrations in `migrations/` are additive and the owner applies reviewed
migrations separately. The test suite applies every migration to in-memory SQLite,
so `npm test` is the safe local check. Migrations 0004 and 0005 add the admin,
activity-log, import and confirm tables.

### 3. Set the secrets

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put ADMIN_IDS
npx wrangler secret put SUPER_ADMIN_ID
```

- `TELEGRAM_BOT_TOKEN` — the BotFather token.
- `TELEGRAM_WEBHOOK_SECRET` — any long random string. The Worker checks
  `X-Telegram-Bot-Api-Secret-Token` and rejects anything else.
- `ADMIN_IDS` — comma-separated numeric Telegram user ids. These are bootstrap
  admins: they keep their existing powers and are locked against removal through the
  bot. `/myid` in a private chat shows an id.
- `SUPER_ADMIN_ID` — the owner's numeric Telegram id. It enables Admin management
  and is never silenced. If it is missing or invalid, Admin management is disabled
  and admins are never silenced by accident.
- `FORCE_REPLIES` — optional variable. Set it to `1` as a break-glass override for
  every silence switch. Remove it when the incident is over.

Secrets are never written to `wrangler.toml`, the repository or a log.

### 4. Deploy

```bash
npx wrangler deploy
```

The Worker has one path: `/webhook` and only `POST` is accepted. Other paths return
404; a non-POST returns 405. One cron trigger runs every minute; the dispatcher
decides what to do at each minute.

### 5. Point Telegram at the webhook

Use your own environment variables; do not paste the token into a shell history you
share.

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -d "url=https://<your-worker-domain>/webhook" \
  -d "secret_token=${TELEGRAM_WEBHOOK_SECRET}" \
  -d 'allowed_updates=["message","edited_message","callback_query"]'
```

`message` covers tasks, replies and service messages such as a member leaving;
`edited_message` covers edits; `callback_query` covers the inline buttons. The bot
does not need or ask for chat-member updates.

### 6. First admin setup

In a private chat with the bot, as an admin:

1. `/setchat -100...` — the supergroup's numeric id (the negative id, usually
   starting `-100`).
2. `/maptopic 101 Global`, then one line per Army topic. Untracked topics are
   ignored.
3. `/setters add 123456789` for each setter id.
4. `/addmember Global 2026-06-01` followed by one `@username` or numeric id per
   line, optionally followed by an X username on the same line. Up to 8 lines per
   command. For a larger list, use the bulk loader:

   ```bash
   node tools/members-to-sql.mjs --in private/members.csv --out private/members.sql
   npx wrangler d1 execute telegram-task-tracker --remote --file private/members.sql
   ```

   The list is CSV or plain text (`username or id, optional X username, Army,
   join day`). It validates every Army against the seeded names and fails with the
   line number on a typo, warns on duplicate ids or usernames, prints counts per
   Army, and appends a members/open-memberships verification `SELECT`. It uses the
   same one-open-membership and no-overlap rules as `/addmember`; keep the list and
   SQL in `private/` or `local-data/`.
5. `/settings`. While you are still setting up, and while another admin is in the group, set
   `chat_messages_enabled = false` so the bot stays silent in the group; turn it on when ready.
   During a parallel run also set `duplicate_notice_enabled = false`.
6. `/status` to confirm the webhook, last update, cron, row counts and database
   size.

### 7. Configure the rest

- **Armies:** the five names are seeded. Use `/maptopic <topic-id> <Army>` to map a
  topic. `/topics` lists the mapping.
- **Setters:** `/setters`, `/setters add <id>`, `/setters remove <id>`. Setters
  get the daily task summary as a private message, so each setter must press Start
  once.
- **Admins:** bootstrap `ADMIN_IDS` are locked env admins. The super admin can add,
  remove and change bot-added admins and their permission groups in Admin
  management. The super admin and bootstrap admins cannot be removed or demoted
  through the bot.
- **Members:** `/members`, `/unlinked`, `/member @user`, `/remove @user [day]`,
  `/restore @user`, `/relink @user <new-id>`,
  `/editmember @user x <x-name> | army <Army> | join <day>` and
  `/erase @user confirm`.
- **Unlinked people:** when the bot sees a message from, or a Start in DM from, a
  user whose username matches a pending member, it links the id. A linked member's
  changed username is updated on sight.

## Member commands

| Command | What it does |
| --- | --- |
| `/start` | This month's score, X/CHAT split and outstanding tasks with links |
| `/outstanding 2026-06 2` | Outstanding tasks for a month/range, page 2 |
| `/score 2026-06` | The same for a month |
| `/score 2026-06-01..2026-06-30` | The same for a range |
| `/score 2026-06-15` | A single UTC day |
| `/myid` | Show the numeric Telegram id to give an admin |

Scores are always recomputed from the stored tasks, memberships, replies and links.
Member commands are limited to 10 per user per UTC minute, and a member range is
capped at 366 days, so one member cannot read years of history repeatedly.

## Admin commands

Admin commands are private-chat only. Everyone else is ignored.

### Admin menu

An admin who sends `/start` or `/menu` in a private chat gets buttons instead of
typing commands:

- **Member scores**: choose an Army, then this month, last month or the last 7
  days, then read the table (40 members per page).
- **Member management**: list members (choose an Army first, then 10 per page),
  add, remove or edit. Adding, removing and editing show the exact command to send,
  and tapping a member opens their card. "Unlinked" means the Telegram id is not
  known yet; it links by itself when the person posts in the group or presses Start.
- **Task management**: add a task manually. Send `/addtasks` with message links, one
  per line (in the group tap Copy link on each task). For each link the bot forwards
  the message to your private chat, reads the sender, time and links, deletes the
  copy, and records the task. Tasks that already exist are skipped and listed.
  Failures say why (not a setter, hidden sender, no link, wrong topic, other group).
  Up to 4 new tasks are read per message because of the free plan's 50 queries per
  request; send the same message again for the rest.
- **Deleted tasks**: Telegram never tells a bot that a message was deleted, so a deleted
  task keeps counting until it is voided. After the 00:05 UTC digest the bot asks Telegram,
  task by task, whether yesterday's tasks still exist (at most 30 a night, about one a second).
  If any look deleted, admins get a second message that says so, with a Void button for each.
  Nothing is voided automatically and the digest counts do not change until you tap Void.
  The probe sends nothing visible: it asks Telegram to edit the message's buttons, and Telegram
  answers "can't be edited" for a message that exists and "message to edit not found" for one that
  is gone. If Telegram rate-limits the bot or the bot cannot see the group, the check stops, flags
  nothing, and says how many tasks it could not check. `/checkdeleted` runs the same check on demand
  (up to 20 tasks). Set the variable `DELETED_CHECK=off` to turn the nightly check off.
  **Not yet verified against real Telegram:** the two answer texts above come from Telegram's known
  behaviour. Confirm once by deleting a test task and sending `/checkdeleted`.

- **Admin management** (super admin sees everything; other admins only their
  permission groups): Sync status, Diagnostics, Switches, Silence everyone /
  Restore replies, Admins, Audit log, Logs, Data checks, Failed & outbox, Impact,
  Export members CSV and Import. Only the super admin can add, remove or change
  admins, read the audit/activity logs or export data. Admin management is disabled
  when `SUPER_ADMIN_ID` is missing or invalid.
- **Sync status** rule: up to date means 0 failed updates, 0 unsent outbox rows, no
  webhook error in the last hour, and the additive admin/import schema present.
- **Switches**: `trial_mode` and `chat_messages_enabled` each ask for confirmation.
  `trial_mode` is a label only. Panic asks once and silences everyone except the
  super admin; Restore replies turns the member/admin switches off. A silence flip
  also drops queued unsent direct replies and callback answers for the newly
  silenced roles, but never group posts or admin alerts.
- **Logs**: last entries, filters (members, admins, denied, silenced), per-user
  first/last seen and a seven-day usage summary. Only ids, role, command/button name,
  outcome and reason are stored, never message text.
- **Data checks**: blank X handles, missing Telegram ids, unlinked members, orphaned
  rows, plus a deleted-task check button. **Impact** shows Army and member
  contributions for the current month, paginated. **Export members CSV** is
  confirmed and sent only to the super admin's private chat; it contains personal
  data. **Import** accepts Telegram Desktop JSON, CSV or pasted rows, shows a dry
  run, asks for confirmation, then applies in small chunks from the every-minute
  cron (2 rows per tick) until done, retries failed rows and can be undone by
  import id. Apply starts a lease, Pause/Cancel stop it, and Continue now remains a
  manual fallback. Files over 1 MB and imports over 500 rows are refused; split a
  large Telegram export by date range. XLSX is not supported and needs no
  dependency.

Every screen has a Back button. The menu only reads; it changes nothing by itself.
Non-admins still get the normal `/start` score.

| Command | What it does |
| --- | --- |
| `/admin` | Admin management menu (sync, diagnostics, switches, panic, admins, logs, data checks, impact, export, import) |
| `/help` | The command list |
| `/admin import` | Import JSON/CSV/pasted rows, or `/admin import undo <id>` |
| `/admin logs [filter] [page]` | Activity log; `/admin logs user <id>` and `/admin usage` |
| `/admin checks`, `/admin failed`, `/admin retry` | Data checks, failed/outbox list and retry |
| `/admin impact [page]`, `/admin export`, `/admin audit [page]` | Impact, confirmed CSV export, audit viewer |
| `/setchat <id>` | Set the supergroup id |
| `/topics`, `/maptopic <topic> <Army>` | List or change topic mapping |
| `/setters [add|remove] <id>` | List or change setters |
| `/members [page]`, `/unlinked`, `/member @user` | Member list and detail |
| `/addmember <Army> [join-day]` + lines | Bulk add/update; 8 lines per command, or use `tools/members-to-sql.mjs` |
| `/remove @user [day]`, `/restore @user` | Remove or restore tracking |
| `/relink @user <new-id>` | Link to a new Telegram id |
| `/editmember @user x <x> \| army <Army> \| join <day>` | Edit member fields |
| `/erase @user confirm` | Permanently erase member personal data |
| `/score <Army> [range] [page]` | Army score table and average |
| `/missed <Army> [70\|85\|90\|custom] [range]` | Members below a percentage |
| `/audit @user [range] [page]` | Every eligible task, done/missed, with reason |
| `/tasks <Army> [today\|week] [page]` | Tasks with a Remove button each |
| `/void <link>`, `/undo <link>` | Void or undo by pasted link; choices if several |
| `/checkdeleted [YYYY-MM-DD]` | Ask Telegram now whether the tasks of a UTC day (default yesterday and today) still exist; lists the ones that look deleted with a Void button each |
| `/complete @user <task-link> [reason]` | Manual completion |
| `/uncomplete @user <task-link> [reason]` | Remove a manual completion |
| `/duplicates`, `/override <reply-link> [reason]` | Duplicate list and override |
| `/unrecognised`, `/unclassified` | Flagged task and reply lists |
| `/settings` | Tunable settings with buttons |
| `/status` | Last update/cron/digest/health/backup, counts, webhook, database size, group/topic/setter setup, `TRIAL` when trial_mode is on, and a final Check line (OK, or what needs attention) |
| `/report [range]` | One live summary of all five Armies; default this month so far |
| `/backup` | Queue a whole-database JSON file to the admin |
| `/retryfailed` | Replay failed updates |

A missed task can also be added by replying `/task` to the setter's message in the
topic. Setters and admins only.

Every void, add, override, removal, restore and erase is appended to the audit log
with the actor id, action, target, time and reason. The audit table rejects UPDATE
and DELETE in the database.

## Duplicate notices

When a linked, eligible member replies to a task and every qualifying link in the
reply was already used earlier, the bot replies once in the same topic:

> ⚠️ Duplicate link: this link was already used earlier, so this reply does not
> count. Reply to the task again with a new link.

It never says who used the link first. If a later edit, an admin void or an override
makes the reply count, the bot edits its own notice to
`✅ Updated: this reply now counts` instead of posting again.

No notice is sent for a non-member, a reply with no qualifying link, a wrong kind
unless `notify_wrong_type` is on, an already completed task, or an edit that does
not change the status. More than five notices to one member inside a minute become
one combined notice.

Notices go through the outbox. It drains about one message per second in a minute
cron, obeys 429 `Retry-After`, keeps permanent failures visible in `/status`, and
does not delete an unsent notice. The bot must be allowed to post in the topic.

## Backups

`/report` is a manual, admin-private summary. It uses the same score rows as
`/score`, shows every Army in seed order, defaults to this month so far, accepts the
same month/day/range arguments, sends one message and never runs on a cron.

`/backup` queues a JSON document containing every table. The next cron run sends it
to the admin who asked, usually within a minute. A weekly backup is queued to the
first admin on Monday at 00:30 UTC.

**Hard rule: no real Telegram usernames, X accounts, Telegram ids or member lists in
this repository, ever.** Not in code, tests, docs, examples, issues or pull requests.
Use made-up names such as `user_a` and `x_a`. `tests/no-real-accounts.test.mjs` fails
the build if a real-looking X link, roster row or tracked `private/` file appears.

Real exports, old score tables and local databases belong in `private/` or
`local-data/`, both ignored; the tools refuse a repository path outside those
folders. The backup includes member ids, usernames, links, audit rows and raw failed
updates. Keep it private. There is no automatic restore command in this version: the JSON is
a full dump for manual recovery, inspection or moving to another SQLite/D1 database.
A restore is a manual operation and is **not built**. Erasing a member does not
remove a backup that was already sent to an admin; delete that file separately.

## Privacy and what is stored

The bot stores only what scoring and admin work need:

- tasks: chat id, message id, topic id, Army, setter id, time, links, type, edit/void
  fields;
- replies with links: message id, sender user id, time, links;
- orphan replies with classified links, for 30 days;
- duplicate notices: reply and notice message ids and status;
- members: Telegram user id, Telegram username, optional X username, created time;
- memberships: Army, start day, end day;
- audit log: actor id, action, target id, time, reason, and before/after for admin
  and settings changes; append-only;
- activity log: timestamp, actor id/role, kind, command/button name, outcome and
  reason, for 30 days by default (`log_retention_days`); never message text;
- import batches and items: ids, timestamps, links, state and counts; never message
  text;
- failed updates: the raw update JSON, for 14 days — the only place message text is
  stored;
- settings, the outbox, and a one-day command throttle counter (`user id`, minute,
  count). Sent outbox rows are deleted after seven days.

Nothing else from the chat is stored. People who only chat and never post a task
reply, never match a pending member and never orphan-reply leave no row. Logs, if
enabled on the host, must contain ids only; the code itself does not log member names
or the bot token.

`/erase @user confirm` permanently deletes the member row, memberships, that
member's replies, reply links, notices, manual completions, queued DMs to that id and
failed updates that name that id. The audit entry keeps only the internal member id,
which no longer exists. If the same id is also a setter, remove it separately with
`/setters remove`; task rows keep the setter id for provenance. Removing from
tracking is different: it keeps history and only closes the membership row.

## Troubleshooting

- **401 from `/webhook`** — the `X-Telegram-Bot-Api-Secret-Token` header does not
  match `TELEGRAM_WEBHOOK_SECRET`, or `setWebhook` was called without
  `secret_token`.
- **Task posts are not recorded** — check privacy mode is off and the bot was
  re-added; the topic is mapped; the sender id is in setters; the message has a link;
  `/status` shows the webhook and last update.
- **A setter gets no daily summary** — the setter has not pressed Start in a private
  chat with the bot. A bot cannot start that chat.
- **Duplicate notices do not appear** — `duplicate_notice_enabled` is off, the bot
  cannot post in the topic, the task is already completed, or the reply is from a
  non-member/unlinked person. `/status` shows unsent outbox rows.
- **Scores look wrong** — check the member's join/removal days, whether the task was
  edited or voided, whether the link is a duplicate, the own-link setting, and
  whether the task is `unrecognised`. `/audit` shows the reason per task.
- **The webhook shows a last error or pending updates** — the daily health check and
  `/status` warn admins without printing a private URL or raw error. Check the
  Worker route and secret, then retry failed updates.
- **D1 errors** — the free plan has daily read/write limits and a 500 MB database.
  `/status` warns at 350 MB. See [docs/PERFORMANCE.md](docs/PERFORMANCE.md).
- **Buttons do nothing** — only admins can press admin buttons. Every press
  re-checks the clicker.
- **A reply was edited or deleted** — edits are re-read; deletions are invisible to
  bots. Void the task manually if it was deleted.

## Limits and things that are not verified

- A bot cannot see messages posted before it joined, messages in chats it is not in,
  deleted messages, or ordinary messages while privacy mode is on.
- A Telegram Desktop export contains final message text, not edit history or deleted
  messages. The importer in `tools/` is an owner-run local tool; see
  [docs/PARALLEL-RUN.md](docs/PARALLEL-RUN.md).
- The forum-topic `reply_to_message` quirk is **not verified** in the Bot API docs.
  The bot does not rely on it: only a stored task message id counts.
- Telegram `left_chat_member` delivery and the exact private-supergroup forum-topic
  message-link shape are **not verified**.
- The "about 20 messages a minute per group" figure is an operating assumption, not
  a published Bot API limit. The outbox is deliberately slow.
- `sendDocument` multipart backup and `ctx.waitUntil` drain are standard platform
  features but are not measured on a live deploy here.
- The free-plan limits and the 500 MB database limit were read from Cloudflare's docs
  on 2026-12-16; re-check them before relying on them.
- A whole-database backup reads every table and builds JSON in one run. Its read
  and CPU cost on a large database is **not verified**; it may exceed the free
  plan's 10 ms CPU target. Erase cannot remove a backup already sent.
- The daily cron jobs run on exact UTC minutes (00:05, 00:10, 00:30, 03:00, 18:00). If
  Cloudflare skips that minute, the job waits for the next day. `/status` shows
  when the digest, health check and backup last ran.
- `/addmember` accepts at most 8 lines per command because of the free D1 query
  budget. Use `tools/members-to-sql.mjs` for a larger list.
- Member commands are throttled to 10 per user per UTC minute and ranges are capped
  at 366 days; hitting either limit asks the member to wait or shorten the range.
- Tests use `node:sqlite`, which Node 22 still marks experimental.

## Development

```bash
npm test
```

The suite runs on Node 22 with no database mocks: every query runs on real SQLite
with the real migrations. It covers the link table, worked examples, eligibility
edges, duplicates, edits, voids, overrides, notices, cron, the importer on synthetic
fixtures, a 1,320-scenario SPEC oracle property test across three fixed seeds,
the importer/webhook parity test, and `EXPLAIN QUERY PLAN` checks. The CI check is named `tests`.

The oracle test accepts `ORACLE_SEED` and `ORACLE_SCENARIOS` for a custom primary
run; the two extra CI seeds use 60 scenarios each. For example:

```bash
ORACLE_SEED=0x0BADF00D ORACLE_SCENARIOS=500 npm test
```

Docs:

- [docs/SPEC.md](docs/SPEC.md) — the rules and implementation decisions
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) — free-plan limits and query plans
- [docs/PARALLEL-RUN.md](docs/PARALLEL-RUN.md) — month-long comparison
- [docs/TEST-MAP.md](docs/TEST-MAP.md) — every rule and setting to its test

## Licence

MIT. See [LICENSE](LICENSE). Use at your own risk.

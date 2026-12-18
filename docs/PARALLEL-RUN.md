# Parallel run

Run the old bot and this bot side by side for one month before switching. Both
track the same synthetic-or-owner data on the owner's own machine; nothing from a
real export or a real score table is ever committed to this repository or pasted
into an issue.

## 1. Prepare the new bot

1. Create the Cloudflare Worker, D1 database and secrets from the README.
2. In a private chat with the new bot, map each Army topic with
   `/maptopic <topic-id> <Army>`, add the setters with `/setters add <id>`, and add
   members with `/addmember <Army> [join-day]` and one line per member.
3. Do **not** enable duplicate notices yet.

## 2. Turn duplicate notices off while both run

In `/settings`, set:

```
duplicate_notice_enabled = false
```

While both bots are in the group, two duplicate warnings are noise and the old bot
may also react. Other tunable settings can be changed later with the same screen or
with `--setting` in the verifier.

## 3. Build a local comparison database

Export the group from Telegram Desktop to JSON (the owner does this, not the
agent). One-chat export is simplest. Keep every real file in `private/` or
`local-data/` in the working copy; both are ignored. The tools refuse an input or
database path inside the repository unless it is in one of those folders, and
`.gitignore` blocks `result.json`, `*export*.json`, `old-scores*.txt`, `*.db` and
`*.sql` as a second guard.

```bash
node tools/import-telegram-export.mjs \
  --export private/result.json \
  --db private/tasks-local.sqlite \
  --map 101=Global --map 102=Vietnamese --map 103=Persian \
  --map 104=Turkish --map 105=Russian \
  --setter 900
```

For a large member list, use the bulk loader instead of dozens of `/addmember`
commands. It accepts plain text or CSV (`username or id, optional X username,
Army, join day`), writes SQL, and the owner applies that file with Wrangler:

```bash
node tools/members-to-sql.mjs --in private/members.csv --out private/members.sql
npx wrangler d1 execute telegram-task-tracker --remote --file private/members.sql
```

It validates every Army name against the seeded five and fails with the line number
on a typo, warns on duplicate ids or usernames in the list, prints counts per Army,
and appends a `SELECT` for members and open memberships per Army to check against
the sheet. It uses the same one-open-membership and no-overlap rules as
`/addmember`; the database overlap trigger remains the final guard. It does not
write audit rows, so run it once rather than replaying it. D1 rejects
`BEGIN`/`COMMIT`; the file is applied statement by statement, so a partial failure
leaves earlier members in place. Check the command output and the final `SELECT` if
that happens.

The first line must be one Army topic per `--map`. If the mappings were already
created in D1, the same mapping is used from the local database; the flags above
just make a fresh local file self-contained.

The importer uses the real migrations, parser, store functions and scoring. It reads
the final state of the export:

- setter messages in mapped topics with links become tasks;
- direct replies with links become completions or orphan replies;
- a reply to a reply is not a completion;
- a plain post whose `reply_to_message_id` equals the topic id is not an orphan.

It cannot recreate edit history or deleted messages. The export only has the final
text, so a link added by an edit may look like an original link. This is a known
export limitation, not a bot difference. Backdated joins and removals must be set in
the local database or in the bot; the export does not contain membership history.

## 4. Paste the old score table

Copy the old bot's score table text as-is, one line per member:

```
@user_a 38 0 41 92.7%
@user_b 40 0 41 97.6%
```

Then compare:

```bash
node tools/verify-old-scores.mjs \
  --scores private/old-scores.txt \
  --db private/tasks-local.sqlite \
  --army Persian \
  --range 2026-06
```

The verifier prints:

- `OK @member 38/41 (92.7%)` when the aggregate matches;
- `DIFF @member — counted 37 vs old 38; percent ...` when it does not;
- every eligible local task for that member with `done` or `missed` and the reason
  (`duplicate link`, `wrong link type`, `no reply`, `task unrecognised`,
  `reply excluded by admin`, or `manual completion`);
- `Only in local` for members the old text did not list;
- `missing local member` for a name the local database cannot match.

To try a different strictness without changing the bot, pass settings:

```bash
node tools/verify-old-scores.mjs ... \
  --setting dedupe_scope=month \
  --setting profile_only_x_counts=true \
  --setting task_own_link_counts=true
```

The verifier writes the setting into the local database before scoring. It prints
the effective settings. The real bot's settings are changed separately in
`/settings`.

## 5. Compare every day

Export and verify at least weekly, and always at the end of the month. Record each
difference with the task link and the reason. Fix a genuine difference in the bot or
in the local mapping, then re-run.

Common non-bot differences:

- the export is missing a task the old bot saw live, or has a deleted message the
  old bot never saw;
- the local membership join/removal days were not backdated;
- the export only has final text, so an edited link's time is unknown;
- the old table uses display names rather than usernames, so it cannot be matched;
- the old bot counts a bonus; this bot has no bonus and ignores it;
- old settings differ (`dedupe_scope`, profile-only, bare chat, shortened links,
  own link). Use `--setting` to find the matching strictness.

## 6. Switch

After a full month with no unexplained differences:

1. Set `duplicate_notice_enabled = true` again on the new bot.
2. Remove the old bot from the group, or stop it.
3. Keep the old score table and export until the owner is satisfied, then delete
   them. They are personal data and never belong in the repository.

## Limits

- The importer is a local tool. It is not deployed and never runs in the Worker.
- The Telegram Desktop export format is not a stable public API. The importer reads
  `messages`, `text` (string or array), `text_entities`-like link objects,
  `reply_to_message_id`, `from_id`, `date_unixtime`, and
  `forum_topic_id`/`topic_id`/`message_thread_id`. If a future export uses another
  field, the summary shows fewer tasks; the owner should inspect the JSON, not paste
  it into an issue.
- Hidden `text_link` URLs are read from `href`/`url` on the export object. That shape
  is **not verified** against every Telegram Desktop version.
- The comparison is only as good as the pasted old table. A malformed line is
  ignored.

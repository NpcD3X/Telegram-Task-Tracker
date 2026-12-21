# Instructions for coding agents

This repo is a Cloudflare Worker (Telegram task tracker) with a D1 database. It
is built and run by one owner. Read this file first and follow it on every task.
A task normally arrives as a GitHub issue ("work issue N").

## Hard rules

- Never put real Telegram usernames, X accounts, user, chat or channel IDs,
  message links, member lists or real names anywhere in the repo: code, tests,
  fixtures, docs, issues, PRs or reports. Use made-up values (user_a,
  example.com). The no-real-accounts test must stay green.
- Never print, request or commit secrets. Secrets are set by the owner in
  Cloudflare. Never paste env values into logs, replies or reports.
- Free tier only. Do not add paid services or dependencies that need a card. If a
  change could cost money, stop and say so in the PR.
- Never run `wrangler d1 migrations apply` or write to the live D1 database.
  Schema changes are additive SQL files in `migrations/` (CREATE TABLE IF NOT
  EXISTS, no drops or renames). The code must keep working if a new table does
  not exist yet. The reviewer applies schema to the live database after the owner
  approves.
- Never merge. Open a draft PR. The owner merges.
- No emoji in bot messages.

## Limits to design for

Workers free plan: 10 ms CPU, 50 subrequests and 50 D1 queries per invocation.
Chunk long work, make every step idempotent (Telegram and queues can deliver
twice) and never let an error escape the webhook (always return 200).

## How to work

- Branch from the latest `main`. Make small commits. Run `node --test`; the full
  suite must be green before every push.
- Add tests with synthetic data for everything you change.
- Direct replies to users go through the one silent-mode gate in `src/admin.js`.
  Do not send to users by any other path.
- Put the report in the PR description (what changed, schema SQL if any, test
  counts, open questions). A long report goes on a branch named
  `agent/report-<topic>` and is never merged.
- Sign comments "🤖 Agent:" and your own review notes "[agent review]". Keep chat replies short: PR number, head commit, CI
  status, test counts, open questions.
- If the issue is unclear or conflicts with these rules, stop and ask in the
  issue instead of guessing.

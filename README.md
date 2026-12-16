# Telegram Task Tracker

A small Telegram bot that tracks ambassador tasks in a forum supergroup, one topic
per Army, and shows each member their completion rate and outstanding tasks.

> **Project status:** under construction. The rules the bot must follow are in
> [docs/SPEC.md](docs/SPEC.md). Setup and operating instructions will be added
> when the implementation is complete.

## About this project

This is a personal project, built and run by one person for their own ambassador
community. It runs on Cloudflare Workers with a D1 database on the free plan, which
is the only setup that is built and tested. It is shared as-is under the MIT
licence: fork it, change it, host it however you like, or take parts of it. It is
not an official product of any company or project, there is no support or roadmap,
and issues or pull requests may not get a reply. Use it at your own risk.

## Hosting

Only Cloudflare Workers + D1 is supported and tested. The scoring logic is plain
SQLite, so porting it to another host should be possible, but that is up to you.

## Licence

MIT. See [LICENSE](LICENSE).

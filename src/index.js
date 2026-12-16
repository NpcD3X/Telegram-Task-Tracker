// Cloudflare Worker entry point.
//
// The only HTTP path is the Telegram webhook, protected by the secret header.
// There is no public dashboard, static file or debug route.

import { d1Adapter } from './db.js';
import { handleWebhookRequest } from './webhook.js';
import { makeTelegram, parseAdminIds } from './telegram.js';
import { runCron } from './cron.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/webhook') {
      return new Response('not found', { status: 404 });
    }
    const db = d1Adapter(env.DB);
    return handleWebhookRequest(request, {
      db,
      webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
      adminIds: parseAdminIds(env.ADMIN_IDS),
      now: Math.floor(Date.now() / 1000),
      telegram: makeTelegram(env.TELEGRAM_BOT_TOKEN),
    });
  },

  async scheduled(controller, env) {
    const db = d1Adapter(env.DB);
    await runCron(controller, db, {
      telegram: makeTelegram(env.TELEGRAM_BOT_TOKEN),
      adminIds: parseAdminIds(env.ADMIN_IDS),
      now: Math.floor((controller?.scheduledTime ?? Date.now()) / 1000),
    });
  },
};

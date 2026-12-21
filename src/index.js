// Cloudflare Worker entry point.
//
// The only HTTP path is the Telegram webhook, protected by the secret header.
// There is no public dashboard, static file or debug route.

import { d1Adapter } from './db.js';
import { handleWebhookRequest } from './webhook.js';
import { makeTelegram, parseAdminIds } from './telegram.js';
import { runCron } from './cron.js';
import { drainOutbox } from './outbox.js';
import { parseSuperAdminId, policyFromEnv } from './admin.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/webhook') {
      return new Response('not found', { status: 404 });
    }
    const db = d1Adapter(env.DB);
    const telegram = makeTelegram(env.TELEGRAM_BOT_TOKEN);
    const now = Math.floor(Date.now() / 1000);
    const response = await handleWebhookRequest(request, {
      db,
      webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
      adminIds: parseAdminIds(env.ADMIN_IDS),
      // The env half of the one reply policy. The webhook adds the switches.
      policy: policyFromEnv(env),
      now,
      telegram,
    });
    if (ctx?.waitUntil) {
      // Command replies and receipts are not rate-limited notices, so send them
      // right after the response. Duplicate notices stay for the cron drain.
      ctx.waitUntil(drainOutbox(db, {
        telegram, now, budget: 5, immediateOnly: true,
      }));
    }
    return response;
  },

  async scheduled(controller, env) {
    const db = d1Adapter(env.DB);
    await runCron(controller, db, {
      telegram: makeTelegram(env.TELEGRAM_BOT_TOKEN),
      adminIds: parseAdminIds(env.ADMIN_IDS),
      superAdminId: parseSuperAdminId(env.SUPER_ADMIN_ID),
      now: Math.floor((controller?.scheduledTime ?? Date.now()) / 1000),
      deletedCheck: String(env.DELETED_CHECK ?? 'on').trim().toLowerCase() !== 'off',
    });
  },
};

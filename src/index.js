// Cloudflare Worker entry point.
//
// The only HTTP path is the Telegram webhook. It is protected by the secret header
// and there is no public dashboard, static file or debug route.

import { d1Adapter } from './db.js';
import { handleWebhookRequest } from './webhook.js';
import { parseAdminIds } from './telegram.js';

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
    });
  },

  async scheduled() {
    // The cron dispatcher is added with the admin/member interface. Until then the
    // single trigger is configured but does no work.
  },
};

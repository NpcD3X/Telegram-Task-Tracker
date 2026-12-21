// Shared context for processUpdate tests.
//
// Tests default to "replies are on for everyone" so they exercise command
// behaviour, not the silent gate. A silent-mode test passes explicit switches
// (or openReplies: false) and checks that nothing was sent.

import { buildPolicy } from '../../src/admin.js';
import { readSettings } from '../../src/settings.js';
import { fakeTelegram } from '../../src/telegram.js';
import { CHAT, ADMIN_ID, telegramDate } from './updates.mjs';

export async function makeCtx(world, {
  telegram = fakeTelegram(),
  now = telegramDate('2026-06-01', '12:00:00'),
  adminIds = [ADMIN_ID],
  superAdminId = null,
  forceReplies = false,
  openReplies = true,
  settings = {},
  supergroupChatId = CHAT,
  policy = null,
  ...rest
} = {}) {
  world.settings = await readSettings(world.adapter);
  const open = openReplies
    ? { silent_members: false, silent_admins: false, silent_everyone: false }
    : {};
  const effective = { ...world.settings, ...open, ...settings };
  world.settings = effective;
  return {
    settings: effective,
    supergroupChatId,
    adminIds,
    now,
    telegram,
    retryFailed: async () => ({ tried: 0, succeeded: 0, failed: 0 }),
    policy: policy ?? buildPolicy({
      superAdminId,
      forceReplies,
      settings: effective,
    }),
    ...rest,
  };
}

// The /status command ends with a one-line Check verdict and a Group line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import { ADMIN_ID, prepareSupergroup, privateUpdate } from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { makeCtx } from './helpers/context.mjs';
import { fakeTelegram } from '../src/telegram.js';
import { readSettings } from '../src/settings.js';

let counter = 0;
async function status(world) {
  counter += 1;
  const context = await makeCtx(world, {
    telegram: fakeTelegram(), now: Math.floor(Date.now() / 1000),
  });
  await processUpdate(world.adapter, privateUpdate({
    fromId: ADMIN_ID, username: 'admin', text: '/status', messageId: 9000 + counter,
  }), context);
  const row = await world.adapter.get("SELECT * FROM outbox WHERE method = 'sendMessage' ORDER BY id DESC LIMIT 1");
  return JSON.parse(row.params_json).text;
}

test('a fresh install says what is still missing', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const text = await status(world);
    assert.match(text, /Group: NOT set/);
    assert.match(text, /Check: needs attention: .*group not set/);
    assert.match(text, /no setters/);
    assert.match(text, /no members loaded/);
  } finally {
    world.close();
  }
});

test('a fully set up install says OK', async () => {
  const world = await makeWorld({ members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }] });
  try {
    await prepareSupergroup(world);
    const text = await status(world);
    assert.match(text, /Group: set · topics \d+\/\d+ · setters [1-9]/);
    assert.match(text, /Check: OK/);
  } finally {
    world.close();
  }
});

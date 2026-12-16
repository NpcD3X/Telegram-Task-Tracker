// Setter receipt, shared by automatic task recording and a manual /task add.

import { enqueueOutbox } from './outbox.js';
import { escapeHtml, utcTimeLabel } from './telegram.js';

export function taskTypeLabel(type) {
  if (type === 'X') return 'X';
  if (type === 'CHAT') return 'chat';
  return 'unrecognised';
}

export async function recordSetterReceipt(db, {
  task, armyName, links, setterId, now,
}) {
  if (!links.length) return;
  const text = `Recorded: ${escapeHtml(armyName)} Army, ${taskTypeLabel(task.type)} task, ${utcTimeLabel(task.postedAt)} UTC, ${escapeHtml(links[0].url)}`;
  await enqueueOutbox(db, {
    method: 'sendMessage',
    params: { chat_id: setterId, text, parse_mode: 'HTML' },
    dedupeKey: `setter-receipt:${task.chatId}:${task.messageId}`,
    sendAfter: now,
    now,
  });
}

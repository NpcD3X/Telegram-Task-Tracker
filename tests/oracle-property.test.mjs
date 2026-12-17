import test from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/sqlite.mjs';
import { makeWorld } from './helpers/world.mjs';
import {
  ADMIN_ID, CHAT, SETTER_ID, messageUpdate, prepareSupergroup, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { sqliteAdapter } from '../src/db.js';
import { addDays, getMemberScore, getScoreRows } from '../src/scoring.js';
import { classifyTask, parseLink } from '../src/links.js';
import { normaliseSettings } from '../src/settings.js';
import { oracleArmyRows, oracleMemberScore, oracleReport } from './oracle/oracle.mjs';
import { buildReport } from '../src/report.js';

const DEFAULT_SEED = 0xA11CE2026;
const DEFAULT_SCENARIOS = 1200;
const SEED = Number(process.env.ORACLE_SEED ?? DEFAULT_SEED);
const SCENARIOS = Number(process.env.ORACLE_SCENARIOS ?? DEFAULT_SCENARIOS);
const EXTRA_SEEDS = [0x5EED5EED, 0x1234ABCD];
const EXTRA_SCENARIOS = 60;
const CHAT_ID = -1001000000001;
const ARMIES = [1, 2, 3, 4, 5];
const START = '2026-05-01';

function seedLabel(seed) {
  return `0x${seed.toString(16).toUpperCase()}`;
}

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function pick(random, items) {
  return items[Math.floor(random() * items.length)];
}

function int(random, minimum, maximum) {
  return minimum + Math.floor(random() * (maximum - minimum + 1));
}

function dayAt(index) {
  return addDays(START, index);
}

function timestamp(day, time) {
  return Math.floor(Date.parse(`${day}T${time}Z`) / 1000);
}

function makePools() {
  const status = [];
  for (let id = 1000; id < 1012; id += 1) {
    for (const url of [
      `https://x.com/user_${id}/status/${id}`,
      `https://twitter.com/user_${id}/status/${id}?s=20`,
      `https://fxtwitter.com/user_${id}/status/${id}/photo/1`,
      `https://x.com/i/status/${id}`,
    ]) {
      status.push(parseLink(url));
    }
  }
  const profiles = [];
  for (let id = 0; id < 6; id += 1) {
    profiles.push(parseLink(`https://x.com/profile_${id}`));
  }
  const telegram = [];
  const telegramBare = [];
  for (let id = 100; id < 112; id += 1) {
    for (const url of [
      `https://t.me/army_chat/${id}`,
      `https://telegram.me/army_chat/topic/${id}?single`,
      `https://t.me/c/123456/topic/${id}`,
      `https://telegram.dog/army_chat/${id}`,
    ]) {
      telegram.push(parseLink(url));
    }
    telegramBare.push(parseLink(`https://t.me/army_chat_${id}`));
  }
  const discord = [];
  for (let id = 200; id < 212; id += 1) {
    for (const url of [
      `https://discord.com/channels/10/20/${id}`,
      `https://discordapp.com/channels/10/20/${id}`,
      `https://canary.discord.com/channels/10/20/${id}`,
      `https://ptb.discord.com/channels/10/20/${id}`,
    ]) {
      discord.push(parseLink(url));
    }
  }
  const shortened = [];
  for (let id = 0; id < 4; id += 1) shortened.push(parseLink(`https://t.co/short_${id}`));
  const other = [
    parseLink('https://example.com/a'),
    parseLink('https://x.com.evil.com/path'),
    parseLink('https://notx.com/a/status/1'),
  ];
  return { status, profiles, telegram, telegramBare, discord, shortened, other };
}

const POOLS = makePools();

function normaliseMessageLinks(links) {
  const map = new Map();
  for (const link of links) {
    const identity = link.key ?? `url:${link.url}`;
    const existing = map.get(identity);
    if (!existing) {
      map.set(identity, { ...link });
    } else if (link.active) {
      // A later active copy models an edit that re-added a removed link.
      map.set(identity, {
        ...link,
        active: true,
        removedAt: null,
        linkTime: Math.max(existing.linkTime, link.linkTime),
      });
    }
  }
  return [...map.values()];
}

function cleanLink(random, link, postedAt, editAt, forceRemoved = false) {
  const removed = forceRemoved || random() < 0.18;
  return {
    kind: link.kind,
    key: link.key,
    url: link.url,
    active: !removed,
    linkTime: random() < 0.25 ? editAt : postedAt,
    removedAt: removed ? editAt : null,
  };
}

function buildScenario(seed, index) {
  const random = makeRandom(seed + index);
  const settings = normaliseSettings({
    profile_only_x_counts: random() < 0.3 ? 'true' : 'false',
    bare_chat_link_counts: random() < 0.3 ? 'true' : 'false',
    shortened_links_count: random() < 0.3 ? 'true' : 'false',
    task_own_link_counts: random() < 0.3 ? 'true' : 'false',
    dedupe_scope: random() < 0.5 ? 'all' : 'month',
  });
  const memberCount = int(random, 3, 6);
  const members = [];
  const memberships = [];
  for (let memberIndex = 0; memberIndex < memberCount; memberIndex += 1) {
    const member = {
      id: memberIndex + 1,
      userId: 1001 + memberIndex,
      username: `user_${memberIndex}`,
    };
    members.push(member);
    const start = int(random, 0, 40);
    let current = { memberId: member.id, armyId: pick(random, ARMIES), from: dayAt(start), to: null };
    memberships.push(current);
    if (random() < 0.4) {
      const move = start + int(random, 4, 30);
      current.to = dayAt(move);
      current = { memberId: member.id, armyId: pick(random, ARMIES), from: dayAt(move), to: null };
      memberships.push(current);
    }
    if (random() < 0.45) {
      const remove = start + int(random, 12, 45);
      if (current.from < dayAt(remove)) {
        current.to = dayAt(remove);
        if (random() < 0.5) {
          current = {
            memberId: member.id,
            armyId: pick(random, ARMIES),
            from: dayAt(remove + int(random, 3, 12)),
            to: null,
          };
          memberships.push(current);
        }
      }
    }
  }

  const tasks = [];
  const taskCount = int(random, 9, 16);
  for (let taskIndex = 0; taskIndex < taskCount; taskIndex += 1) {
    const messageId = 1000 + taskIndex;
    const dayIndex = int(random, 0, 100);
    const time = random() < 0.18 ? '23:59:59' : random() < 0.18 ? '00:00:00' : `1${int(random, 0, 9)}:0${int(random, 0, 9)}:00`;
    const day = dayAt(dayIndex);
    const postedAt = timestamp(day, time);
    const editAt = postedAt + int(random, 60, 7200);
    const typeRoll = random();
    const activeLinks = [];
    const removedLinks = [];
    const add = (link, forceRemoved = false) => {
      const cleaned = cleanLink(random, link, postedAt, editAt, forceRemoved);
      (cleaned.active ? activeLinks : removedLinks).push(cleaned);
    };
    if (typeRoll < 0.55) {
      add(pick(random, POOLS.status));
      if (random() < 0.35) add(pick(random, POOLS.profiles));
      if (random() < 0.2) add(pick(random, POOLS.telegram), true);
    } else if (typeRoll < 0.85) {
      add(random() < 0.5 ? pick(random, POOLS.telegram) : pick(random, POOLS.discord));
      if (random() < 0.25) add(pick(random, POOLS.telegramBare), true);
    } else {
      add(pick(random, random() < 0.5 ? POOLS.telegram : POOLS.other));
      add(pick(random, POOLS.status), true);
      if (random() < 0.5) add(pick(random, POOLS.other));
    }
    if (activeLinks.length === 0) add(pick(random, POOLS.other));
    const finalLinks = normaliseMessageLinks([...activeLinks, ...removedLinks]);
    const activeForType = finalLinks.filter((link) => link.active).map((link) => ({ kind: link.kind }));
    const type = classifyTask(activeForType);
    tasks.push({
      chatId: CHAT_ID,
      messageId,
      topicId: 100 + pick(random, ARMIES),
      armyId: pick(random, ARMIES),
      postedAt,
      postedDay: day,
      type,
      voided: random() < 0.1,
      links: finalLinks,
    });
  }

  const replies = [];
  const replyCount = int(random, 12, 22);
  for (let replyIndex = 0; replyIndex < replyCount; replyIndex += 1) {
    const messageId = 2000 + replyIndex;
    const task = pick(random, tasks);
    const member = pick(random, members);
    const dayIndex = int(random, 0, 100);
    const time = random() < 0.15 ? '23:59:59' : random() < 0.15 ? '00:00:00' : `1${int(random, 0, 9)}:1${int(random, 0, 9)}:00`;
    const postedAt = timestamp(dayAt(dayIndex), time);
    const editAt = postedAt + int(random, 60, 7200);
    const links = [];
    const addReply = (link, forceActive = true) => {
      const cleaned = cleanLink(random, link, postedAt, editAt, !forceActive);
      links.push(cleaned);
    };
    const validPool = task.type === 'X'
      ? POOLS.status
      : task.type === 'CHAT'
        ? [...POOLS.telegram, ...POOLS.discord]
        : POOLS.other;
    const useOwn = random() < 0.2 && task.links.some((link) => link.active && link.key);
    if (useOwn) {
      const own = task.links.find((link) => link.active && link.key);
      addReply(parseLink(own.url));
    }
    if (random() < 0.55) addReply(pick(random, validPool));
    if (settings.profile_only_x_counts && random() < 0.2) addReply(pick(random, POOLS.profiles));
    if (settings.bare_chat_link_counts && random() < 0.2) addReply(pick(random, POOLS.telegramBare));
    if (settings.shortened_links_count && random() < 0.2) addReply(pick(random, POOLS.shortened));
    if (random() < 0.2) addReply(pick(random, POOLS.other));
    if (links.length === 0) addReply(pick(random, validPool));
    let finalLinks = normaliseMessageLinks(links);
    if (!finalLinks.some((link) => link.active)) {
      addReply(pick(random, validPool));
      finalLinks = normaliseMessageLinks(links);
    }
    const replyToReply = random() < 0.12 && replies.length > 0
      ? pick(random, replies).messageId
      : task.messageId;
    replies.push({
      chatId: CHAT_ID,
      messageId,
      replyTo: replyToReply,
      senderUserId: member.userId,
      postedAt,
      postedDay: dayAt(dayIndex),
      excluded: random() < 0.04,
      override: random() < 0.1,
      links: finalLinks,
    });
  }

  const manual = [];
  const manualSeen = new Set();
  for (let index = 0; index < int(random, 0, 2); index += 1) {
    const task = pick(random, tasks);
    const member = pick(random, members);
    const key = `${task.messageId}:${member.id}`;
    if (manualSeen.has(key)) continue;
    manualSeen.add(key);
    manual.push({
      taskChatId: CHAT_ID,
      taskMessageId: task.messageId,
      memberId: member.id,
      active: true,
    });
  }

  return { members, memberships, tasks, replies, manual, settings };
}

async function insertScenario(db, scenario) {
  const adapter = sqliteAdapter(db);
  for (const member of scenario.members) {
    await adapter.run(
      'INSERT INTO members (id, user_id, username, created_at) VALUES (?, ?, ?, 0)',
      [member.id, member.userId, member.username],
    );
  }
  for (const membership of scenario.memberships) {
    await adapter.run(
      `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
       VALUES (?, ?, ?, ?)`,
      [membership.memberId, membership.armyId, membership.from, membership.to],
    );
  }
  for (const task of scenario.tasks) {
    await adapter.run(
      `INSERT INTO tasks
        (chat_id, message_id, topic_id, army_id, setter_id, posted_at, posted_day, type,
         voided_at, edited_at, created_at)
       VALUES (?, ?, ?, ?, 900, ?, ?, ?, ?, NULL, 0)`,
      [
        task.chatId, task.messageId, task.topicId, task.armyId, task.postedAt,
        task.postedDay, task.type, task.voided ? task.postedAt + 3600 : null,
      ],
    );
    const seen = new Set();
    for (const link of task.links) {
      const identity = link.key ?? `url:${link.url}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const linkDay = new Date(link.linkTime * 1000).toISOString().slice(0, 10);
      await adapter.run(
        `INSERT INTO links
          (chat_id, message_id, origin, identity, key, kind, url, link_time, link_day, link_month, removed_at)
         VALUES (?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          task.chatId, task.messageId, identity, link.key, link.kind, link.url,
          link.linkTime, linkDay, linkDay.slice(0, 7), link.removedAt,
        ],
      );
    }
  }
  for (const reply of scenario.replies) {
    await adapter.run(
      `INSERT INTO replies
        (chat_id, message_id, reply_to_message_id, sender_user_id, posted_at, posted_day, edited_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      [reply.chatId, reply.messageId, reply.replyTo, reply.senderUserId, reply.postedAt, reply.postedDay],
    );
    const seen = new Set();
    for (const link of reply.links) {
      const identity = link.key ?? `url:${link.url}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const linkDay = new Date(link.linkTime * 1000).toISOString().slice(0, 10);
      await adapter.run(
        `INSERT INTO links
          (chat_id, message_id, origin, identity, key, kind, url, link_time, link_day, link_month, removed_at)
         VALUES (?, ?, 'reply', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          reply.chatId, reply.messageId, identity, link.key, link.kind, link.url,
          link.linkTime, linkDay, linkDay.slice(0, 7), link.removedAt,
        ],
      );
    }
    if (reply.excluded) {
      await adapter.run(
        `INSERT INTO reply_exclusions (chat_id, message_id, reason, created_by, created_at)
         VALUES (?, ?, 'test', 1, 0)`,
        [reply.chatId, reply.messageId],
      );
    }
    if (reply.override) {
      await adapter.run(
        `INSERT INTO duplicate_overrides (reply_chat_id, reply_message_id, reason, created_by, created_at)
         VALUES (?, ?, 'test', 1, 0)`,
        [reply.chatId, reply.messageId],
      );
    }
  }
  for (const row of scenario.manual) {
    await adapter.run(
      `INSERT INTO manual_completions
        (task_chat_id, task_message_id, member_id, reason, created_by, created_at)
       VALUES (?, ?, ?, 'test', 1, 0)`,
      [row.taskChatId, row.taskMessageId, row.memberId],
    );
  }
  return adapter;
}

const ranges = [
  { startDay: '2026-06-01', endDayExclusive: '2026-07-01', label: 'June' },
  { startDay: '2026-05-15', endDayExclusive: '2026-08-15', label: 'custom' },
];

async function runPropertySuite(seed, count) {
  for (let index = 0; index < count; index += 1) {
    const scenario = buildScenario(seed, index);
    const db = openTestDb();
    try {
      const adapter = await insertScenario(db, scenario);
      for (const range of ranges) {
        for (const armyId of ARMIES) {
          const actual = await getScoreRows(adapter, {
            armyId, startDay: range.startDay, endDayExclusive: range.endDayExclusive,
            settings: scenario.settings,
          });
          const expected = oracleArmyRows(
            scenario, armyId, range.startDay, range.endDayExclusive, scenario.settings,
          );
          assert.deepEqual(
            actual.map((row) => ({
              member_id: row.member_id,
              user_id: row.user_id,
              username: row.username,
              eligible: row.eligible,
              counted: row.counted,
            })),
            expected,
            `seed ${seedLabel(seed)} scenario ${index} army ${armyId} range ${range.label}`,
          );
        }
      }
      for (const member of scenario.members) {
        const actual = await getMemberScore(adapter, {
          memberId: member.id,
          startDay: ranges[1].startDay,
          endDayExclusive: ranges[1].endDayExclusive,
          settings: scenario.settings,
        });
        const expected = oracleMemberScore(
          scenario, member.id, ranges[1].startDay, ranges[1].endDayExclusive, scenario.settings,
        );
        assert.deepEqual(actual, expected, `seed ${seedLabel(seed)} scenario ${index} member ${member.id}`);
      }
    } catch (error) {
      if (error?.message?.includes(`seed ${seedLabel(seed)}`)) throw error;
      throw new Error(`seed ${seedLabel(seed)} scenario ${index}: ${error?.message ?? error}`);
    } finally {
      db.close();
    }
  }
}

test(`the real SQL score matches the SPEC oracle (${SCENARIOS} scenarios, seed ${seedLabel(SEED)})`, async () => {
  await runPropertySuite(SEED, SCENARIOS);
});

test('the real SQL also matches the oracle on two more CI seeds', async () => {
  for (const seed of EXTRA_SEEDS) {
    await runPropertySuite(seed, EXTRA_SCENARIOS);
  }
});

test('report numbers match the oracle on 60 scenarios', async () => {
  for (let index = 0; index < 60; index += 1) {
    const scenario = buildScenario(SEED, index);
    const db = openTestDb();
    try {
      const adapter = await insertScenario(db, scenario);
      for (const range of ranges) {
        const actual = await buildReport(adapter, {
          startDay: range.startDay,
          endDayExclusive: range.endDayExclusive,
          rangeLabel: range.label,
          settings: scenario.settings,
        });
        const expected = oracleReport(
          scenario, range.startDay, range.endDayExclusive, scenario.settings,
        );
        assert.deepEqual(
          {
            armies: actual.armies.map((army) => ({
              id: army.id, name: army.name, tasks: army.tasks, x: army.x, chat: army.chat,
              members: army.members, average: army.average,
            })),
            totalTasks: actual.totalTasks,
            totalAverage: actual.totalAverage,
          },
          expected,
          `seed ${seedLabel(SEED)} report scenario ${index} range ${range.label}`,
        );
      }
    } catch (error) {
      if (error?.message?.includes(`seed ${seedLabel(SEED)}`)) throw error;
      throw new Error(`seed ${seedLabel(SEED)} report scenario ${index}: ${error?.message ?? error}`);
    } finally {
      db.close();
    }
  }
});

test('shuffled arrival order and double replay produce identical scores', async () => {
  const now = telegramDate('2026-06-30', '23:00:00');
  const members = [
    { username: 'user_0', userId: 1001, joinDay: '2026-05-01' },
    { username: 'user_1', userId: 1002, joinDay: '2026-05-01' },
  ];
  const worldA = await makeWorld({ members });
  const worldB = await makeWorld({ members });
  try {
    await prepareSupergroup(worldA);
    await prepareSupergroup(worldB);
    const updates = [];
    for (let index = 0; index < 6; index += 1) {
      updates.push(messageUpdate({
        updateId: 100 + index,
        messageId: 500 + index,
        fromId: SETTER_ID,
        username: 'setter',
        date: telegramDate('2026-06', `10:0${index}:00`),
        text: `https://x.com/setter/status/${800 + index}`,
      }));
    }
    for (let index = 0; index < 10; index += 1) {
      updates.push(messageUpdate({
        updateId: 200 + index,
        messageId: 600 + index,
        fromId: 1001 + (index % 2),
        username: `user_${index % 2}`,
        date: telegramDate('2026-06', `11:${String(index).padStart(2, '0')}:00`),
        replyTo: 500 + (index % 6),
        text: `https://x.com/reply_${index}/status/${900 + index}`,
      }));
    }
    const contextA = { settings: worldA.settings, supergroupChatId: CHAT, adminIds: [ADMIN_ID], now };
    const contextB = { settings: worldB.settings, supergroupChatId: CHAT, adminIds: [ADMIN_ID], now };
    for (const update of updates) {
      await processUpdate(worldA.adapter, update, contextA);
      await processUpdate(worldA.adapter, update, contextA);
    }
    const random = makeRandom(0xBADC0DE);
    const shuffled = [...updates];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    for (const update of shuffled) {
      await processUpdate(worldB.adapter, update, contextB);
      await processUpdate(worldB.adapter, update, contextB);
    }
    for (const armyId of [1]) {
      assert.deepEqual(
        await getScoreRows(worldB.adapter, {
          armyId, startDay: '2026-06-01', endDayExclusive: '2026-07-01', settings: worldB.settings,
        }),
        await getScoreRows(worldA.adapter, {
          armyId, startDay: '2026-06-01', endDayExclusive: '2026-07-01', settings: worldA.settings,
        }),
      );
    }
    for (const member of [1, 2]) {
      assert.deepEqual(
        await getMemberScore(worldB.adapter, {
          memberId: member, startDay: '2026-06-01', endDayExclusive: '2026-07-01',
          settings: worldB.settings,
        }),
        await getMemberScore(worldA.adapter, {
          memberId: member, startDay: '2026-06-01', endDayExclusive: '2026-07-01',
          settings: worldA.settings,
        }),
      );
    }
  } finally {
    worldA.close();
    worldB.close();
  }
});

test('edge fixtures always compare at 23:59:59 and 00:00:00 UTC', () => {
  const scenario = {
    members: [{ id: 1, userId: 1001, username: 'user_0' }],
    memberships: [{ memberId: 1, armyId: 1, from: '2026-06-15', to: null }],
    tasks: [
      {
        chatId: CHAT_ID, messageId: 1, armyId: 1, postedDay: '2026-06-14',
        postedAt: timestamp('2026-06-14', '23:59:59'), type: 'X', voided: false,
        links: [{ kind: 'x_status', key: 'x:1', url: 'https://x.com/a/status/1', active: true, linkTime: timestamp('2026-06-14', '23:59:59'), removedAt: null }],
      },
      {
        chatId: CHAT_ID, messageId: 2, armyId: 1, postedDay: '2026-06-15',
        postedAt: timestamp('2026-06-15', '00:00:00'), type: 'X', voided: false,
        links: [{ kind: 'x_status', key: 'x:2', url: 'https://x.com/a/status/2', active: true, linkTime: timestamp('2026-06-15', '00:00:00'), removedAt: null }],
      },
    ],
    replies: [],
    manual: [],
    settings: normaliseSettings({}),
  };
  assert.equal(oracleArmyRows(scenario, 1, '2026-06-01', '2026-07-01', scenario.settings)[0].eligible, 1);
});

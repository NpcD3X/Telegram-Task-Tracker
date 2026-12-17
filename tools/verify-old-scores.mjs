// Compare locally computed scores with the old bot's pasted score table.
//
// The old lines look like:  <name> <score> <bonus> <eligible> <percent>
// The verifier prints every difference by member, and for a differing member it
// prints every eligible local task with its done/missed reason.
//
// Synthetic fixtures only in this repository. Never paste a real score table into
// an issue or commit.

import { readFileSync } from 'node:fs';
import { assertPrivatePath, openLocalDb, parseCli, list } from './lib.mjs';
import {
  displayName,
  formatPercent,
  getMemberAudit,
  getMemberScore,
  percentageTenths,
} from '../src/scoring.js';
import { readSettings, writeSetting } from '../src/settings.js';

export function parseOldScoreLine(line) {
  const text = String(line).trim();
  if (text === '' || text.startsWith('#')) return null;
  const parts = text.split(/\s+/);
  if (parts.length < 5) return null;
  const percentRaw = parts[parts.length - 1].replace('%', '');
  const eligibleRaw = parts[parts.length - 2];
  const bonusRaw = parts[parts.length - 3];
  const scoreRaw = parts[parts.length - 4];
  const name = parts.slice(0, -4).join(' ');
  if (!/^\d+$/.test(scoreRaw) || !/^\d+$/.test(eligibleRaw)) return null;
  const bonus = Number(bonusRaw);
  const percent = Number(percentRaw);
  if (!Number.isFinite(bonus) || !Number.isFinite(percent)) return null;
  return {
    name,
    score: Number(scoreRaw),
    bonus,
    eligible: Number(eligibleRaw),
    percent,
    raw: text,
  };
}

async function findMemberByName(db, name) {
  const clean = String(name).replace(/^@/, '').toLowerCase();
  let member = await db.get('SELECT * FROM members WHERE username = ?', [clean]);
  if (!member) member = await db.get('SELECT * FROM members WHERE x_username = ?', [clean]);
  if (!member) {
    const internal = await db.get('SELECT * FROM members WHERE id = ?', [Number(name)]);
    if (internal) member = internal;
  }
  return member;
}

function taskReport(auditRows) {
  return auditRows.map((row) => {
    const mark = row.is_counted ? 'done' : 'missed';
    const link = `chat ${row.chat_id} message ${row.message_id}`;
    return `    task ${row.posted_day} ${row.type} ${link} -> ${mark} (${row.flag_reason})`;
  });
}

/**
 * Verify one pasted old-bot table.
 * Returns { lines, differences, matched, missing }.
 */
export async function verifyOldScores(db, text, {
  armyId, startDay, endDayExclusive, settings, rangeLabel = `${startDay}..${endDayExclusive}`,
}) {
  const lines = [];
  const differences = [];
  const missing = [];
  const localRows = await db.all(
    `SELECT m.id, m.username
     FROM members m
     JOIN memberships ms ON ms.member_id = m.id
     WHERE ms.army_id = ?
       AND ms.active_from_day < ?
       AND (ms.active_to_day IS NULL OR ms.active_to_day > ?)
     GROUP BY m.id`,
    [armyId, endDayExclusive, startDay],
  );
  const seen = new Set();

  lines.push(`Range: ${rangeLabel}`);
  for (const rawLine of String(text).split(/\r?\n/)) {
    const old = parseOldScoreLine(rawLine);
    if (!old) continue;
    const member = await findMemberByName(db, old.name);
    if (!member) {
      missing.push(old.name);
      const line = `missing local member: ${old.name}`;
      differences.push(line);
      lines.push(`DIFF ${line}`);
      continue;
    }
    seen.add(member.id);
    const score = await getMemberScore(db, {
      memberId: member.id, startDay, endDayExclusive, settings,
    });
    const localPercent = percentageTenths(score.counted, score.eligible);
    const oldPercent = Math.round(old.percent * 10);
    const reasons = [];
    if (score.counted !== old.score) reasons.push(`counted ${score.counted} vs old ${old.score}`);
    if (score.eligible !== old.eligible) reasons.push(`eligible ${score.eligible} vs old ${old.eligible}`);
    if (localPercent !== oldPercent) reasons.push(`percent ${formatPercent(score.counted, score.eligible)} vs old ${old.percent}%`);
    if (old.bonus !== 0) reasons.push(`old bonus ${old.bonus} is ignored (this bot has no bonus)`);

    if (reasons.length === 0) {
      lines.push(`OK ${displayName(member)} ${formatPercent(score.counted, score.eligible)}`);
      continue;
    }
    differences.push(`${displayName(member)}: ${reasons.join('; ')}`);
    lines.push(`DIFF ${displayName(member)} — ${reasons.join('; ')}`);
    const audit = await getMemberAudit(db, {
      memberId: member.id, startDay, endDayExclusive, settings,
    });
    lines.push(...taskReport(audit));
  }

  for (const row of localRows) {
    if (seen.has(row.id)) continue;
    lines.push(`Only in local: ${row.username ? `@${row.username}` : `member ${row.id}`}`);
  }
  return { lines, differences, missing };
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                        */
/* ------------------------------------------------------------------------- */

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (!args.scores || !args.db || !args.army || !args.range) {
    console.error('Usage: node tools/verify-old-scores.mjs --scores old.txt --db local.sqlite --army Persian --range 2026-06 [--setting dedupe_scope=month]');
    process.exitCode = 2;
    return;
  }
  assertPrivatePath(args.scores, '--scores');
  assertPrivatePath(args.db, '--db');
  const { adapter, db } = openLocalDb(args.db);
  try {
    const army = await adapter.get('SELECT * FROM armies WHERE lower(name) = lower(?)', [args.army]);
    if (!army) throw new Error(`unknown Army ${args.army}`);
    const { parseRange } = await import('../src/scoring.js');
    const range = parseRange(args.range, args.now ? Number(args.now) : Math.floor(Date.now() / 1000));
    if (!range) throw new Error(`invalid range ${args.range}`);

    for (const setting of list(args.setting)) {
      const [key, ...rest] = String(setting).split('=');
      await writeSetting(adapter, key, rest.join('='));
    }
    const settings = await readSettings(adapter);
    console.log(JSON.stringify(settings));
    const text = readFileSync(args.scores, 'utf8');
    const result = await verifyOldScores(adapter, text, {
      armyId: army.id,
      startDay: range.startDay,
      endDayExclusive: range.endDayExclusive,
      settings,
      rangeLabel: range.label,
    });
    console.log(result.lines.join('\n'));
    if (result.differences.length > 0) {
      console.log(`\n${result.differences.length} difference(s).`);
      process.exitCode = 2;
    } else {
      console.log('\nNo differences.');
    }
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Verify failed: ${error.message}`);
    process.exitCode = 1;
  });
}

// Bulk member SQL generator, for the owner to run locally.
//
// Input: a plain text or CSV list with columns:
//   username or numeric id, optional X username, Army, join day
// Example:
//   @user_a,x_a,Persian,2026-06-01
//   1002,,Global,2026-06-01
//   1003,Persian,2026-06-01          (no X username)
//
// Output: a SQL file for `wrangler d1 execute <db> --remote --file <file>`.
// The file maps one member to one open membership, closes a different Army row
// on the join day and relies on the database overlap trigger for impossible gaps,
// matching /addmember's rules. It does not write audit rows; run it once, then use
// the bot for later edits.
//
// Every real list and every generated SQL file must stay in private/ or
// local-data/ when inside the repository.

import { readFileSync, writeFileSync } from 'node:fs';
import { cleanUsername, cleanXUsername } from '../src/members.js';
import { isValidDay } from '../src/scoring.js';
import { assertPrivatePath, parseCli } from './lib.mjs';

export const SEEDED_ARMIES = ['Global', 'Vietnamese', 'Persian', 'Turkish', 'Russian'];
const ARMY_BY_NAME = new Map(SEEDED_ARMIES.map((name) => [name.toLowerCase(), name]));

function parseCsvLine(line) {
  const fields = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(value.trim());
      value = '';
    } else {
      value += char;
    }
  }
  fields.push(value.trim());
  return fields;
}

function parseFields(line) {
  return line.includes(',') ? parseCsvLine(line) : line.split(/\s+/).filter(Boolean);
}

/** Parse the bulk list into validated entries. */
export function parseMemberList(text) {
  const entries = [];
  let first = true;
  let lineNumber = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    lineNumber += 1;
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = parseFields(line);
    if (first && fields.some((field) => /^(username|user|id)$/i.test(field))) {
      first = false;
      continue;
    }
    first = false;
    if (fields.length < 3 || fields.length > 4) {
      throw new Error(`line ${lineNumber} needs 3 or 4 fields: ${line}`);
    }
    const [identity, ...rest] = fields;
    const hasX = rest.length === 3;
    const xField = hasX ? rest[0] : null;
    const armyInput = hasX ? rest[1] : rest[0];
    const joinDay = hasX ? rest[2] : rest[1];
    const army = ARMY_BY_NAME.get(String(armyInput).toLowerCase());
    if (!isValidDay(joinDay)) throw new Error(`line ${lineNumber}: invalid join day: ${line}`);
    if (!armyInput) throw new Error(`line ${lineNumber}: missing Army: ${line}`);
    if (!army) throw new Error(`line ${lineNumber}: unknown Army "${armyInput}" in: ${line}`);
    if (hasX && xField !== '' && cleanXUsername(xField) === null) {
      throw new Error(`line ${lineNumber}: invalid X username: ${line}`);
    }
    if (/^\d+$/.test(identity.replace(/^@/, ''))) {
      entries.push({
        userId: Number(identity.replace(/^@/, '')),
        username: null,
        xUsername: hasX ? cleanXUsername(xField) : null,
        army,
        joinDay,
        line: lineNumber,
      });
    } else {
      const username = cleanUsername(identity);
      if (!username) throw new Error(`line ${lineNumber}: invalid username: ${line}`);
      entries.push({
        userId: null,
        username,
        xUsername: hasX ? cleanXUsername(xField) : null,
        army,
        joinDay,
        line: lineNumber,
      });
    }
  }
  return entries;
}

export function duplicateWarnings(entries) {
  const seen = new Map();
  const warnings = [];
  for (const entry of entries) {
    const key = entry.userId !== null ? `id:${entry.userId}` : `username:${entry.username}`;
    if (seen.has(key)) {
      warnings.push(
        `line ${entry.line}: duplicate ${entry.userId !== null ? 'id' : 'username'} (first seen on line ${seen.get(key)})`,
      );
    } else {
      seen.set(key, entry.line);
    }
  }
  return warnings;
}

export function armyCounts(entries) {
  const counts = new Map(SEEDED_ARMIES.map((name) => [name, 0]));
  for (const entry of entries) counts.set(entry.army, (counts.get(entry.army) ?? 0) + 1);
  return [...counts.entries()].map(([army, count]) => ({ army, count }));
}

function sqlString(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlNumber(value) {
  return Number.isInteger(value) ? String(value) : 'NULL';
}

/**
 * Build the SQL file text. `now` controls created_at for deterministic tests.
 * The SQL assumes the real migrations (armies seeded, overlap triggers present).
 */
export function buildMemberSql(entries, { now = Math.floor(Date.now() / 1000) } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('no member entries');
  for (const entry of entries) {
    if (!ARMY_BY_NAME.has(String(entry.army).toLowerCase())) {
      throw new Error(`unknown Army "${entry.army}"`);
    }
    entry.army = ARMY_BY_NAME.get(String(entry.army).toLowerCase());
  }
  const lines = [
    '-- Generated by tools/members-to-sql.mjs. Do not commit this file.',
    '-- Apply with: wrangler d1 execute <database> --remote --file <this-file>',
    '-- D1 rejects BEGIN/COMMIT. Statements apply in order; the overlap trigger is the guard.',
  ];
  for (const entry of entries) {
    const where = entry.userId !== null
      ? `user_id = ${sqlNumber(entry.userId)}`
      : `username = ${sqlString(entry.username)}`;
    const memberId = `(SELECT id FROM members WHERE ${where} ORDER BY id LIMIT 1)`;
    const armyId = `(SELECT id FROM armies WHERE lower(name) = lower(${sqlString(entry.army)}) LIMIT 1)`;
    lines.push(
      `-- ${entry.username ? `@${entry.username}` : `id ${entry.userId}`} -> ${entry.army} from ${entry.joinDay}`,
      `INSERT INTO members (user_id, username, x_username, created_at)
       SELECT ${sqlNumber(entry.userId)}, ${sqlString(entry.username)}, ${sqlString(entry.xUsername)}, ${sqlNumber(now)}
       WHERE NOT EXISTS (SELECT 1 FROM members WHERE ${where})
         AND EXISTS (SELECT 1 FROM armies WHERE lower(name) = lower(${sqlString(entry.army)}));`,
      `UPDATE members SET x_username = COALESCE(${sqlString(entry.xUsername)}, x_username) WHERE ${where};`,
      `UPDATE memberships SET active_to_day = ${sqlString(entry.joinDay)}
       WHERE member_id = ${memberId}
         AND army_id <> ${armyId}
         AND active_from_day <= ${sqlString(entry.joinDay)}
         AND (active_to_day IS NULL OR active_to_day > ${sqlString(entry.joinDay)});`,
      `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
       SELECT ${memberId}, ${armyId}, ${sqlString(entry.joinDay)}, NULL
       WHERE ${armyId} IS NOT NULL
         AND ${memberId} IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM memberships ms
           WHERE ms.member_id = ${memberId}
             AND ms.active_from_day <= ${sqlString(entry.joinDay)}
             AND (ms.active_to_day IS NULL OR ms.active_to_day > ${sqlString(entry.joinDay)})
         );`,
    );
  }
  lines.push(
    '-- Verification: members and open memberships per Army.',
    `SELECT a.name AS army,
       COUNT(DISTINCT m.id) AS members,
       COUNT(ms.id) AS open_memberships
FROM armies a
LEFT JOIN memberships ms ON ms.army_id = a.id AND ms.active_to_day IS NULL
LEFT JOIN members m ON m.id = ms.member_id
GROUP BY a.name
ORDER BY a.name;`,
    '',
  );
  return lines.join('\n');
}

export function writeMemberSql(inputPath, outputPath, { now } = {}) {
  assertPrivatePath(inputPath, '--in');
  assertPrivatePath(outputPath, '--out');
  const entries = parseMemberList(readFileSync(inputPath, 'utf8'));
  const warnings = duplicateWarnings(entries);
  const counts = armyCounts(entries);
  writeFileSync(outputPath, buildMemberSql(entries, { now }), 'utf8');
  return { entries: entries.length, outputPath, warnings, counts };
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (!args.in || !args.out) {
    console.error('Usage: node tools/members-to-sql.mjs --in private/members.csv --out private/members.sql [--now unix]');
    process.exitCode = 2;
    return;
  }
  try {
    const result = writeMemberSql(args.in, args.out, {
      now: args.now ? Number(args.now) : Math.floor(Date.now() / 1000),
    });
    for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
    for (const row of result.counts) console.log(`${row.army}: ${row.count} entries`);
    console.log(`${result.entries} member entries written to ${result.outputPath}. Keep it private.`);
  } catch (error) {
    console.error(`Members SQL failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}

// Hard rule: no real Telegram usernames or X accounts in this repository.
// Real member lists live only in the owner's private database and in private/
// (which git ignores). This test fails if a real-looking account is committed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ARMIES = 'Global|Vietnamese|Persian|Turkish|Russian';

// Made-up handles used by the tests and docs, and X's own reserved paths.
const ALLOWED_X = new Set([
  'a', 'b', 'c', 'd', 'i', 'alice', 'bob', 'carol', 'sally', 'stranger', 'setter',
  'user_a', 'user_b', 'user_c', 'user_', 'reply_', 'profile_',
  'home', 'status', 'intent', 'share', 'search', 'explore', 'example', 'handle',
]);

function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
    return out.split('\0').filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (['.git', 'node_modules', 'private', 'local-data'].includes(name)) continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else files.push(path.relative(ROOT, full));
      }
    };
    walk(ROOT);
    return files;
  }
}

function textFiles() {
  return trackedFiles().filter((file) => !/\.(png|jpe?g|gif|ico|woff2?|zip)$/i.test(file));
}

test('private folders are never tracked', () => {
  const bad = trackedFiles().filter((file) => /^(private|local-data)\//.test(file));
  assert.deepEqual(bad, []);
});

test('no real X or Twitter account links are committed', () => {
  const found = [];
  for (const file of textFiles()) {
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of text.matchAll(/(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]+)/g)) {
      if (!ALLOWED_X.has(match[1].toLowerCase())) found.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(found, [], 'Use made-up handles such as user_a. Never commit a real account.');
});

test('no member roster lines are committed', () => {
  const found = [];
  const csvRow = new RegExp(`^\\s*@?([A-Za-z0-9_]{3,}),([A-Za-z0-9_]*),(${ARMIES}),\\d{4}-\\d{2}-\\d{2}\\s*$`);
  const tableRow = /^\s*@([A-Za-z0-9_]{3,})\s+https?:\/\/(?:x|twitter)\.com/;
  // Made-up names used by the tests: user_a, user_b, and small numbers such as 1002.
  // Real Telegram ids have 8 to 10 digits and are never allowed.
  const synthetic = (name) => /^user_[a-z0-9]$/i.test(name) || /^[0-9]{1,5}$/.test(name) || ['alice', 'bob', 'carol'].includes(name.toLowerCase());
  for (const file of textFiles()) {
    const lines = readFileSync(path.join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const hit = csvRow.exec(line) || tableRow.exec(line);
      if (hit && !synthetic(hit[1])) found.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], 'Real member lists belong in private/ only.');
});

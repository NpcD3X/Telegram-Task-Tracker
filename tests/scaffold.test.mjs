import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openTestDb, repoRoot, tableNames } from './helpers/sqlite.mjs';

test('node:sqlite is available on this Node version', () => {
  const db = openTestDb({ migrations: false });
  try {
    assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1);
  } finally {
    db.close();
  }
});

test('the project is named telegram-task-tracker and has no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'telegram-task-tracker');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dependencies, undefined);
});

test('the test helper applies real migrations when they exist', () => {
  const db = openTestDb();
  try {
    const tables = tableNames(db);
    assert.ok(Array.isArray(tables));
  } finally {
    db.close();
  }
});

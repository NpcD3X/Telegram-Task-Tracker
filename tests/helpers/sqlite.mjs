// Test helper: open a real SQLite database and apply the real migrations.
//
// Uses node:sqlite, which is built into Node 22 but still marked experimental by
// Node. There are no database mocks anywhere in the test suite: every query runs
// against SQLite with the same migrations that are deployed to D1.

import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, '..', '..');
export const migrationsDir = join(repoRoot, 'migrations');

/** All migration file names, in lexical order. */
export function migrationFiles() {
  try {
    return readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Apply every migration file, in order, to a database. */
export function applyMigrations(db) {
  for (const name of migrationFiles()) {
    db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
  }
  return db;
}

/**
 * Open a fresh in-memory database with the real migrations applied.
 * Pass `{ migrations: false }` to get an empty database.
 */
export function openTestDb(options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  if (options.migrations !== false) applyMigrations(db);
  return db;
}

/** List user tables, sorted. */
export function tableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
}

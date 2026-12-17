// Local SQLite helper for the importer and verifier. These tools are run by the
// owner on their own machine, never by the agent and never with real data in the
// repository.

import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAdapter } from '../src/db.js';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, '..');
const root = repoRoot;
const privateRoots = [join(root, 'private'), join(root, 'local-data')];

/**
 * Real exports, old score tables and local databases must never be committed.
 * A path outside the repository is fine; a path inside it must be in an ignored
 * private folder.
 */
export function assertPrivatePath(filePath, label = 'file') {
  if (typeof filePath !== 'string' || filePath === ':memory:') return filePath;
  const absolute = resolve(filePath);
  const rel = relative(root, absolute);
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  if (!inside) return filePath;
  const privatePath = privateRoots.some(
    (privateRoot) => absolute === privateRoot || absolute.startsWith(`${privateRoot}${sep}`),
  );
  if (!privatePath) {
    throw new Error(
      `${label} is inside the repository but not in private/ or local-data/. Move it to an ignored private folder.`,
    );
  }
  return filePath;
}

export function openLocalDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  const exists = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
    .get();
  if (!exists) {
    const dir = join(root, 'migrations');
    for (const name of readdirSync(dir).filter((item) => item.endsWith('.sql')).sort()) {
      db.exec(readFileSync(join(dir, name), 'utf8'));
    }
  }
  return { db, adapter: sqliteAdapter(db) };
}

export function parseCli(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      result._.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      result[key] = true;
    } else {
      index += 1;
      if (result[key] === undefined) result[key] = next;
      else if (Array.isArray(result[key])) result[key].push(next);
      else result[key] = [result[key], next];
    }
  }
  return result;
}

export function list(value) {
  if (value === undefined || value === true) return [];
  return Array.isArray(value) ? value : [value];
}

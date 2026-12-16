// Small database adapter so the same SQL runs on node:sqlite in tests and on D1
// in the Worker. No ORM, no query builder, no dependencies.

/** Adapt a node:sqlite DatabaseSync. */
export function sqliteAdapter(db) {
  return {
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async get(sql, params = []) {
      const row = db.prepare(sql).get(...params);
      return row ?? null;
    },
    async run(sql, params = []) {
      const result = db.prepare(sql).run(...params);
      return {
        changes: Number(result.changes ?? 0),
        lastInsertRowid: Number(result.lastInsertRowid ?? 0),
      };
    },
  };
}

/** Adapt a Cloudflare D1 binding. */
export function d1Adapter(d1) {
  return {
    async all(sql, params = []) {
      const result = await d1.prepare(sql).bind(...params).all();
      return result.results ?? [];
    },
    async get(sql, params = []) {
      const result = await d1.prepare(sql).bind(...params).all();
      return result.results?.[0] ?? null;
    },
    async run(sql, params = []) {
      const result = await d1.prepare(sql).bind(...params).run();
      return {
        changes: Number(result.meta?.changes ?? 0),
        lastInsertRowid: Number(result.meta?.last_row_id ?? 0),
      };
    },
  };
}

/** Run a callback in a SQLite transaction (tests only). */
export function inTransaction(db, callback) {
  db.exec('BEGIN');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Roles, the single silent-mode gate and the activity log.
//
// One explicit policy object is built by the webhook entry point and threaded
// through processUpdate to every direct-reply entry point. Nothing here reads a
// global switch: a caller either passes its ctx.policy or gets the documented
// fail-safe (members silent, admins on).
//
// Everything tolerates a database where migration 0004 has not run yet: the
// bootstrap env admins and the super admin still work, admin screens say the
// schema update is pending and logging is skipped.

export const SCHEMA_PENDING = 'schema update pending';

/** A positive integer Telegram user id, or null. */
export function parseSuperAdminId(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** super_admin, admin, member or other. Never throws on a missing 0004 table. */
export async function resolveRole(db, userId, { superAdminId = null, adminIds = [] } = {}) {
  const id = Number(userId);
  if (superAdminId && id === Number(superAdminId)) return 'super_admin';
  if ((adminIds ?? []).map(Number).includes(id)) return 'admin';
  try {
    const row = await db.get('SELECT role FROM admins WHERE user_id = ?', [id]);
    if (row && row.role === 'admin') return 'admin';
  } catch {
    // No admins table yet: bootstrap admins above are enough.
  }
  try {
    const row = await db.get('SELECT 1 AS ok FROM members WHERE user_id = ?', [id]);
    if (row) return 'member';
  } catch {
    // No members table: "other" still follows the members switch.
  }
  return 'other';
}

/**
 * The three silent-mode switches. `settings === null` means the read failed:
 * members stay silent and admins keep replies, which is the safer failure.
 */
export function readSwitches(settings) {
  if (!settings) {
    return {
      members: true, admins: false, everyone: false, failed: true,
    };
  }
  return {
    members: settings.silent_members !== false,
    admins: settings.silent_admins === true,
    everyone: settings.silent_everyone === true,
    failed: false,
  };
}

/**
 * The single decision for one direct response.
 *
 * - FORCE_REPLIES always wins.
 * - The super admin is never silenced.
 * - With SUPER_ADMIN_ID missing or invalid admins are never silenced.
 * - An unreadable settings row keeps members silent and admins on.
 */
export function decideReply({
  role, switches = {}, force = false, superAdminId = null,
}) {
  if (force) return { reply: true, reason: 'force_replies' };
  if (role === 'super_admin') return { reply: true, reason: 'super_admin_always' };
  const isAdminRole = role === 'admin';
  if (parseSuperAdminId(superAdminId) === null && isAdminRole) {
    return { reply: true, reason: 'super_admin_missing_admin_on' };
  }
  if (switches.failed) {
    return isAdminRole
      ? { reply: true, reason: 'settings_unreadable_admin_on' }
      : { reply: false, reason: 'settings_unreadable_member_silent' };
  }
  if (switches.everyone) return { reply: false, reason: 'everyone_switch_on' };
  if (isAdminRole) {
    return switches.admins
      ? { reply: false, reason: 'admins_switch_on' }
      : { reply: true, reason: 'admins_default_on' };
  }
  return switches.members
    ? { reply: false, reason: 'members_switch_on' }
    : { reply: true, reason: 'members_default_on' };
}

/** The env half of the policy. The webhook adds the switch half. */
export function policyFromEnv(env = {}) {
  return {
    superAdminId: parseSuperAdminId(env.SUPER_ADMIN_ID),
    forceReplies: String(env.FORCE_REPLIES ?? '').trim() === '1',
  };
}

/** Build the one policy object once, at the webhook boundary. */
export function buildPolicy({
  superAdminId = null, forceReplies = false, settings = null, settingsFailed = false,
} = {}) {
  return {
    superAdminId: parseSuperAdminId(superAdminId),
    forceReplies: forceReplies === true,
    switches: settingsFailed || !settings ? readSwitches(null) : readSwitches(settings),
  };
}

/**
 * Resolve a user's role and the reply decision. A missing policy is treated as
 * an unreadable settings row, never as "everyone is allowed".
 */
export async function gateFor(db, {
  userId, adminIds = [], policy = null,
}) {
  const effective = policy ?? buildPolicy({ settingsFailed: true });
  const role = await resolveRole(db, userId, {
    superAdminId: effective.superAdminId,
    adminIds,
  });
  const decision = decideReply({
    role,
    switches: effective.switches,
    force: effective.forceReplies,
    superAdminId: effective.superAdminId,
  });
  return {
    role,
    switches: effective.switches,
    ...decision,
  };
}

const KINDS = new Set([
  'member_command', 'member_button', 'admin_command', 'admin_button',
  'admin_change', 'denied', 'system',
]);
const OUTCOMES = new Set(['replied', 'silent', 'throttled', 'denied', 'error']);

/**
 * One activity_log insert per event. Never throws, never stores message text.
 * Returns false when the table is missing or the insert failed.
 */
export async function logActivity(db, entry = {}) {
  try {
    const kind = KINDS.has(entry.kind) ? entry.kind : 'system';
    const outcome = OUTCOMES.has(entry.outcome) ? entry.outcome : 'error';
    await db.run(
      `INSERT INTO activity_log
         (ts, actor_id, actor_role, kind, action, target, outcome, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(entry.ts ?? Math.floor(Date.now() / 1000)),
        entry.actorId ?? null,
        entry.actorRole ?? null,
        kind,
        String(entry.action ?? '').slice(0, 80),
        String(entry.target ?? '').slice(0, 80),
        outcome,
        String(entry.reason ?? '').slice(0, 80),
      ],
    );
    return true;
  } catch {
    return false;
  }
}

/** Bounded prune: at most `limit` rows per daily job, never an unbounded delete. */
export async function pruneActivity(db, { now, days = 30, limit = 200 } = {}) {
  const cutoff = Number(now ?? Math.floor(Date.now() / 1000))
    - Math.max(1, Number(days) || 30) * 86400;
  try {
    const rows = await db.all(
      'SELECT id FROM activity_log WHERE ts < ? ORDER BY id LIMIT ?',
      [cutoff, Math.max(1, Math.min(500, Number(limit) || 200))],
    );
    if (!rows.length) return 0;
    const marks = rows.map(() => '?').join(',');
    const result = await db.run(
      `DELETE FROM activity_log WHERE id IN (${marks})`,
      rows.map((row) => row.id),
    );
    return Number(result?.changes ?? 0);
  } catch {
    return 0;
  }
}

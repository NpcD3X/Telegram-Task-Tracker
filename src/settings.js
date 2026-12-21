// Tunable settings. Stored with defaults, validated on read, shown by the admin
// settings screen. These exist so the owner can match an older bot while both
// run in parallel.

export const SETTING_DEFINITIONS = [
  {
    key: 'chat_messages_enabled',
    label: 'Messages in the group chat',
    description: 'Master switch. When false the bot sends nothing to any group or topic. Direct messages to admins and setters still work.',
    default: 'true',
    values: ['true', 'false'],
  },
  {
    key: 'duplicate_notice_enabled',
    label: 'Duplicate notices',
    description: 'Send the short duplicate-link notice in the topic.',
    default: 'true',
    values: ['true', 'false'],
  },
  {
    key: 'notify_wrong_type',
    label: 'Wrong-type notices',
    description: 'Send a notice when a reply has links of the wrong kind.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'profile_only_x_counts',
    label: 'X profile-only counts',
    description: 'Accept an X profile link (no /status/) as an X-task proof.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'bare_chat_link_counts',
    label: 'Bare chat link counts',
    description: 'Accept a Telegram chat link with no message number as proof.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'shortened_links_count',
    label: 'Shortened links count',
    description: 'Accept t.co/bit.ly-style links as proof. They are never resolved.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'dedupe_scope',
    label: 'Dedupe scope',
    description: 'Compare links against all history, or only the same UTC month.',
    default: 'all',
    values: ['all', 'month'],
  },
  {
    key: 'army_average',
    label: 'Army average',
    description: 'Mean of members with tasks, or total counted over total eligible.',
    default: 'mean_of_members',
    values: ['mean_of_members', 'overall'],
  },
  {
    key: 'task_own_link_counts',
    label: 'Task own link counts',
    description: 'Let a reply use the same link that is in the task as proof.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'trial_mode',
    label: 'Trial mode',
    description: 'Mark the bot as running a trial. Stored for the owner and shown in diagnostics.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'silent_members',
    label: 'Silent mode: members',
    description: 'Members get no reply at all. Tracking and scoring keep running.',
    default: 'true',
    values: ['true', 'false'],
  },
  {
    key: 'silent_admins',
    label: 'Silent mode: admins',
    description: 'Admins get no reply at all. The super admin is never silenced.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'silent_everyone',
    label: 'Silent mode: everyone',
    description: 'Nobody except the super admin gets a reply.',
    default: 'false',
    values: ['true', 'false'],
  },
  {
    key: 'log_retention_days',
    label: 'Activity log retention (days)',
    description: 'Entries older than this are pruned in small batches by the daily job.',
    default: '30',
    values: ['7', '14', '30', '60', '90'],
  },
];

export const SETTING_DEFAULTS = Object.fromEntries(
  SETTING_DEFINITIONS.map((definition) => [definition.key, definition.default]),
);

/** Keep only known settings and valid values; anything else falls back. */
export function normaliseSettings(input = {}) {
  const result = { ...SETTING_DEFAULTS };
  for (const definition of SETTING_DEFINITIONS) {
    const raw = input[definition.key];
    if (typeof raw === 'string' && definition.values.includes(raw)) {
      result[definition.key] = raw;
    } else if (typeof raw === 'boolean') {
      result[definition.key] = raw ? 'true' : 'false';
    }
  }
  result.chat_messages_enabled = result.chat_messages_enabled === 'true';
  result.duplicate_notice_enabled = result.duplicate_notice_enabled === 'true';
  result.notify_wrong_type = result.notify_wrong_type === 'true';
  result.profile_only_x_counts = result.profile_only_x_counts === 'true';
  result.bare_chat_link_counts = result.bare_chat_link_counts === 'true';
  result.shortened_links_count = result.shortened_links_count === 'true';
  result.task_own_link_counts = result.task_own_link_counts === 'true';
  result.trial_mode = result.trial_mode === 'true';
  result.silent_members = result.silent_members === 'true';
  result.silent_admins = result.silent_admins === 'true';
  result.silent_everyone = result.silent_everyone === 'true';
  return result;
}

/** Read settings from the database and merge them over the defaults. */
export async function readSettings(db) {
  const rows = await db.all('SELECT key, value FROM settings');
  const input = {};
  for (const row of rows) input[row.key] = row.value;
  return normaliseSettings(input);
}

export async function writeSetting(db, key, value) {
  const definition = SETTING_DEFINITIONS.find((item) => item.key === key);
  if (!definition) throw new Error('unknown setting');
  if (!definition.values.includes(value)) throw new Error('invalid setting value');
  await db.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
  return { key, value };
}

/** A compact text table for the settings screen. */
export function settingsText(settings) {
  const lines = SETTING_DEFINITIONS.map((definition) => {
    const value = settings[definition.key];
    return `${definition.key} = ${value}`;
  });
  return lines.join('\n');
}

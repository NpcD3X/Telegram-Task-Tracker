// Link extraction and canonicalisation.
//
// Public, dependency-free and deliberately strict. Every URL is parsed with the
// WHATWG URL parser and the hostname is compared by exact set membership. The
// parser never throws: hostile input becomes an "other" link or is dropped.

const X_BASE_HOSTS = [
  'x.com',
  'twitter.com',
  'mobile.twitter.com',
  'fxtwitter.com',
  'vxtwitter.com',
  'fixupx.com',
];

export const X_HOSTS = new Set(
  X_BASE_HOSTS.flatMap((host) => [host, `www.${host}`]),
);

export const CHAT_HOSTS = new Set([
  't.me',
  'telegram.me',
  'telegram.dog',
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discord.gg',
]);

export const SHORT_HOSTS = new Set([
  't.co',
  'bit.ly',
  'www.bit.ly',
  'tinyurl.com',
  'www.tinyurl.com',
  'goo.gl',
  'ow.ly',
  'buff.ly',
  'is.gd',
  'cutt.ly',
  'rebrand.ly',
  'shorturl.at',
  's.id',
  'rb.gy',
  'tiny.cc',
  'lnkd.in',
  't.ly',
  'shorturl.gg',
  'bit.do',
  'qr.ae',
  'adf.ly',
]);

const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
const DISCORD_MESSAGE_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
]);

const URL_IN_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`]+/giu;
const KNOWN_HOST_IN_TEXT = new RegExp(
  `(?<![\\w@.-])(?:${[...X_HOSTS, ...CHAT_HOSTS, ...SHORT_HOSTS]
    .map((host) => host.replaceAll('.', '\\.'))
    .join('|')})(?::\\d+)?\\/[^\\s<>"'\`]*`,
  'giu',
);

/** Lower-case a hostname and drop one trailing dot (DNS root dot). */
export function normaliseHost(hostname) {
  return String(hostname).toLowerCase().replace(/\.$/, '');
}

function decode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normaliseDigits(value) {
  if (!/^\d+$/.test(value)) return null;
  const stripped = value.replace(/^0+/, '');
  return stripped === '' ? '0' : stripped;
}

function isUsefulStatusId(value) {
  return /^\d{1,20}$/.test(value);
}

function xLink(url) {
  const host = normaliseHost(url.hostname);
  if (!X_HOSTS.has(host)) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return { kind: 'x_other', key: null };
  const lower = segments.map((part) => part.toLowerCase());

  let statusId = null;
  if (lower[0] === 'i' && lower[1] === 'status' && segments[2]) {
    statusId = segments[2];
  } else if (lower[0] === 'i' && lower[1] === 'web' && lower[2] === 'status' && segments[3]) {
    statusId = segments[3];
  } else {
    const statusAt = lower.findIndex((part, index) => index >= 1 && part === 'status');
    if (statusAt > 0 && segments[statusAt + 1]) statusId = segments[statusAt + 1];
  }

  if (statusId !== null) {
    const id = normaliseDigits(statusId);
    if (isUsefulStatusId(id)) return { kind: 'x_status', key: `x:${id}` };
    return { kind: 'x_other', key: null };
  }

  // A profile-only link: exactly one path segment that is not a known X route.
  const reserved = new Set([
    'i',
    'intent',
    'share',
    'home',
    'explore',
    'search',
    'settings',
    'login',
    'logout',
    'signup',
    'status',
    'messages',
    'notifications',
    'tos',
    'privacy',
  ]);
  if (segments.length === 1 && !reserved.has(lower[0])) {
    return { kind: 'x_profile', key: `xprofile:${decode(segments[0]).toLowerCase()}` };
  }
  return { kind: 'x_other', key: null };
}

function telegramLink(url) {
  const host = normaliseHost(url.hostname);
  if (!TELEGRAM_HOSTS.has(host)) return null;
  const segments = url.pathname.split('/').filter(Boolean).map(decode);
  if (segments.length === 0) return { kind: 'tg_other', key: null };

  const first = segments[0].toLowerCase();
  if (first === 'joinchat' || first === 'addstickers' || first === 'addemoji' || first === 'proxy') {
    return { kind: 'tg_invite', key: null };
  }
  if (segments[0].startsWith('+')) return { kind: 'tg_invite', key: null };
  if (first === 's') return { kind: 'tg_other', key: null };

  if (first === 'c') {
    if (segments.length === 3) {
      const chat = normaliseDigits(segments[1]);
      const message = normaliseDigits(segments[2]);
      if (chat && message) return { kind: 'tg_message', key: `tg:c:${chat.toLowerCase()}:${message}` };
    }
    if (segments.length === 4) {
      const chat = normaliseDigits(segments[1]);
      const message = normaliseDigits(segments[3]);
      if (chat && message) return { kind: 'tg_message', key: `tg:c:${chat.toLowerCase()}:${message}` };
    }
    return { kind: 'tg_other', key: null };
  }

  if (segments.length === 1) {
    return { kind: 'tg_chat', key: `tgchat:${segments[0].toLowerCase()}` };
  }
  if (segments.length === 2) {
    const message = normaliseDigits(segments[1]);
    if (message) return { kind: 'tg_message', key: `tg:${segments[0].toLowerCase()}:${message}` };
    return { kind: 'tg_other', key: null };
  }
  if (segments.length === 3) {
    const message = normaliseDigits(segments[2]);
    if (message) return { kind: 'tg_message', key: `tg:${segments[0].toLowerCase()}:${message}` };
    return { kind: 'tg_other', key: null };
  }
  return { kind: 'tg_other', key: null };
}

function discordLink(url) {
  const host = normaliseHost(url.hostname);
  if (host === 'discord.gg') {
    const code = url.pathname.split('/').filter(Boolean)[0];
    if (code) return { kind: 'discord_invite', key: null };
    return { kind: 'discord_other', key: null };
  }
  if (!DISCORD_MESSAGE_HOSTS.has(host)) return null;

  const segments = url.pathname.split('/').filter(Boolean).map(decode);
  if (segments[0] === 'invite' && segments[1]) {
    return { kind: 'discord_invite', key: null };
  }
  if (segments[0] !== 'channels' || segments.length < 3) {
    return { kind: 'discord_other', key: null };
  }
  const guild = normaliseDigits(segments[1]);
  const channel = normaliseDigits(segments[2]);
  if (!guild || !channel) return { kind: 'discord_other', key: null };
  if (segments.length >= 4) {
    const message = normaliseDigits(segments[3]);
    if (message) return { kind: 'discord_message', key: `dc:${guild}:${channel}:${message}` };
    return { kind: 'discord_other', key: null };
  }
  return { kind: 'discord_other', key: null };
}

function shortenedLink(url) {
  const host = normaliseHost(url.hostname);
  if (!SHORT_HOSTS.has(host)) return null;
  const path = url.pathname.toLowerCase().replace(/\/+$/, '');
  return { kind: 'shortened', key: `short:${host}${path}` };
}

function displayUrl(url) {
  // No credentials, no fragment. A fragment is never sent to a server and can
  // carry tracking junk; credentials must never be stored.
  return `${url.protocol}//${normaliseHost(url.hostname)}${url.port ? `:${url.port}` : ''}${url.pathname}${url.search}`;
}

/**
 * Canonicalise one parsed URL.
 * Returns { kind, key, host, url } or null when the URL is unusable.
 */
export function canonicaliseUrl(url) {
  if (!(url instanceof URL)) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = normaliseHost(url.hostname);
  if (!host) return null;

  let result = null;
  if (X_HOSTS.has(host)) result = xLink(url);
  else if (TELEGRAM_HOSTS.has(host)) result = telegramLink(url);
  else if (host === 'discord.gg' || DISCORD_MESSAGE_HOSTS.has(host)) result = discordLink(url);
  else if (SHORT_HOSTS.has(host)) result = shortenedLink(url);

  return {
    kind: result?.kind ?? 'other',
    key: result?.key ?? null,
    host,
    url: displayUrl(url),
  };
}

/** Parse a raw candidate string. Never throws. */
export function parseLink(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (value === '') return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    value = value.startsWith('//') ? `https:${value}` : `https://${value}`;
  }
  try {
    const url = new URL(value);
    return canonicaliseUrl(url);
  } catch {
    return null;
  }
}

function trimTrailingPunctuation(value) {
  let text = value;
  for (;;) {
    const before = text;
    text = text.replace(/[.,;:!?]+$/, '');
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ]) {
      if (text.endsWith(close)) {
        const opens = text.split(open).length - 1;
        const closes = text.split(close).length - 1;
        if (closes > opens) text = text.slice(0, -1);
      }
    }
    if (text.endsWith('"') || text.endsWith("'") || text.endsWith('’')) {
      text = text.slice(0, -1);
    }
    if (text === before) return text;
  }
}

function addCandidate(found, raw) {
  const cleaned = trimTrailingPunctuation(String(raw));
  const link = parseLink(cleaned);
  if (!link) return;
  const identity = link.key ?? `url:${link.url}`;
  if (found.some((item) => (item.key ?? `url:${item.url}`) === identity)) return;
  found.push(link);
}

function coveredIntervals(entities) {
  const spans = [];
  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;
    if (entity.type !== 'url' && entity.type !== 'text_link') continue;
    if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) continue;
    if (entity.offset < 0 || entity.length <= 0) continue;
    spans.push([entity.offset, entity.offset + entity.length]);
  }
  return spans;
}

function insideAny(span, index) {
  return span.some(([start, end]) => index >= start && index < end);
}

/**
 * Extract links from a Telegram message-shaped object.
 * Reads text, entities, caption and caption_entities.
 * Returns an ordered, de-duplicated array of { kind, key, host, url }.
 */
export function extractLinks(message) {
  const found = [];
  if (!message || typeof message !== 'object') return found;

  let text = typeof message.text === 'string' ? message.text : '';
  let entities = Array.isArray(message.entities) ? message.entities : [];
  if (text === '' && typeof message.caption === 'string') {
    text = message.caption;
    entities = Array.isArray(message.caption_entities) ? message.caption_entities : [];
  }

  // Entities are authoritative. A text_link's visible text is not scanned: the
  // hidden URL is the real link.
  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;
    if (entity.type !== 'url' && entity.type !== 'text_link') continue;
    if (typeof entity.url === 'string' && entity.url.trim() !== '') {
      addCandidate(found, entity.url);
      continue;
    }
    if (
      entity.type === 'url' &&
      Number.isInteger(entity.offset) &&
      Number.isInteger(entity.length) &&
      entity.offset >= 0 &&
      entity.length > 0
    ) {
      const span = text.slice(entity.offset, entity.offset + entity.length);
      if (span) addCandidate(found, span);
    }
  }

  const covered = coveredIntervals(entities);
  for (const pattern of [URL_IN_TEXT, KNOWN_HOST_IN_TEXT]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (typeof match.index !== 'number') continue;
      if (insideAny(covered, match.index)) continue;
      addCandidate(found, match[0]);
    }
  }

  return found;
}

export function isClassifiedKind(kind) {
  return (
    kind.startsWith('x_') ||
    kind.startsWith('tg_') ||
    kind.startsWith('discord_') ||
    kind === 'shortened'
  );
}

export function isXKind(kind) {
  return kind.startsWith('x_');
}

export function isChatKind(kind) {
  return kind.startsWith('tg_') || kind.startsWith('discord_');
}

/** Task type from all links. Empty or mixed/unknown becomes unrecognised. */
export function classifyTask(links) {
  if (!Array.isArray(links) || links.length === 0) return 'unrecognised';
  if (links.every((link) => isXKind(link.kind))) return 'X';
  if (links.every((link) => isChatKind(link.kind))) return 'CHAT';
  return 'unrecognised';
}

/** Is this link a proof for a task of this type, ignoring duplicates? */
export function isQualifyingProof(link, taskType, settings = {}) {
  if (!link || !link.kind) return false;
  if (taskType === 'X') {
    if (link.kind === 'x_status') return true;
    if (link.kind === 'x_profile') return settings.profile_only_x_counts === true;
    if (link.kind === 'shortened') return settings.shortened_links_count === true;
    return false;
  }
  if (taskType === 'CHAT') {
    if (link.kind === 'tg_message' || link.kind === 'discord_message') return true;
    if (link.kind === 'tg_chat') return settings.bare_chat_link_counts === true;
    if (link.kind === 'shortened') return settings.shortened_links_count === true;
    return false;
  }
  return false;
}

/** Human labels used by admin lists. Static strings only. */
export const LINK_KIND_LABELS = {
  x_status: 'X status',
  x_profile: 'X profile only',
  x_other: 'X link, unrecognised form',
  tg_message: 'Telegram message',
  tg_chat: 'Telegram chat only',
  tg_invite: 'Telegram invite',
  tg_other: 'Telegram link, unrecognised form',
  discord_message: 'Discord message',
  discord_invite: 'Discord invite',
  discord_other: 'Discord link, no message',
  shortened: 'Shortened link',
  other: 'Other host',
};

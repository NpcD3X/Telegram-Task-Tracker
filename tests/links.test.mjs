import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicaliseUrl,
  classifyTask,
  extractLinks,
  isClassifiedKind,
  isQualifyingProof,
  parseLink,
  LINK_KIND_LABELS,
} from '../src/links.js';

function canon(raw) {
  return parseLink(raw);
}

function kind(raw) {
  return canon(raw)?.kind;
}

function key(raw) {
  return canon(raw)?.key;
}

const X_CASES = [
  ['https://x.com/alice/status/123', 'x_status', 'x:123'],
  ['http://x.com/alice/status/123', 'x_status', 'x:123'],
  ['https://www.x.com/alice/status/123', 'x_status', 'x:123'],
  ['https://mobile.twitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://www.mobile.twitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://twitter.com/Alice/status/123?s=20&t=abc#frag', 'x_status', 'x:123'],
  ['https://x.com/i/status/123', 'x_status', 'x:123'],
  ['https://x.com/i/web/status/123', 'x_status', 'x:123'],
  ['https://x.com/i/web/status/123/photo/1', 'x_status', 'x:123'],
  ['https://x.com/alice/status/123/photo/1', 'x_status', 'x:123'],
  ['https://x.com/alice/status/123/video/1', 'x_status', 'x:123'],
  ['https://fxtwitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://vxtwitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://fixupx.com/alice/status/123', 'x_status', 'x:123'],
  ['https://www.fxtwitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://www.vxtwitter.com/alice/status/123', 'x_status', 'x:123'],
  ['https://www.fixupx.com/alice/status/123', 'x_status', 'x:123'],
  ['HTTPS://X.COM/ALICE/STATUS/123', 'x_status', 'x:123'],
  ['https://x.com./alice/status/123', 'x_status', 'x:123'],
  ['https://x.com:443/alice/status/123', 'x_status', 'x:123'],
  ['https://x.com/alice/status/000123', 'x_status', 'x:123'],
  ['https://x.com/alice/status/12345678901234567890', 'x_status', 'x:12345678901234567890'],
  ['https://x.com/alice/status/123456789012345678901', 'x_other', null],
  ['https://x.com/alice/status/abc', 'x_other', null],
  ['https://x.com/status/123', 'x_other', null],
  ['https://x.com/alice', 'x_profile', 'xprofile:alice'],
  ['https://x.com/Alice', 'x_profile', 'xprofile:alice'],
  ['https://x.com/alice/', 'x_profile', 'xprofile:alice'],
  ['https://x.com/i', 'x_other', null],
  ['https://x.com/home', 'x_other', null],
  ['https://x.com/', 'x_other', null],
  ['https://x.com', 'x_other', null],
];

const HOSTILE_CASES = [
  ['https://x.com.evil.com/alice/status/123', 'other', null],
  ['https://notx.com/alice/status/123', 'other', null],
  ['https://x.com@evil.com/alice/status/123', 'other', null],
  ['https://evil.com/?next=https://x.com/alice/status/123', 'other', null],
  ['https://evil.com/x.com/alice/status/123', 'other', null],
  ['https://x.com%2eevil.com/alice/status/123', 'other', null],
  ['https://t.me.evil.com/alice/123', 'other', null],
  ['https://t.me@evil.com/alice/123', 'other', null],
  ['https://evil.com/t.me/alice/123', 'other', null],
  ['https://discord.com.evil.com/channels/1/2/3', 'other', null],
  ['https://discord.com@evil.com/channels/1/2/3', 'other', null],
  ['https://telegram.org/alice/123', 'other', null],
  ['https://example.com/alice/status/123', 'other', null],
  ['https://x.com/alice/status/123.example.com', 'x_other', null],
];

const TELEGRAM_CASES = [
  ['https://t.me/MyChannel/123', 'tg_message', 'tg:mychannel:123'],
  ['https://telegram.me/MyChannel/123', 'tg_message', 'tg:mychannel:123'],
  ['https://telegram.dog/MyChannel/123', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/mychannel/123?single', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/mychannel/123?comment=9', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/mychannel/topic/123', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/mychannel/topic/123?thread=5', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/MyChannel/000123', 'tg_message', 'tg:mychannel:123'],
  ['https://t.me/c/123456/789', 'tg_message', 'tg:c:123456:789'],
  ['https://t.me/c/123456/topic/789?single', 'tg_message', 'tg:c:123456:789'],
  ['https://t.me/c/00123/0009', 'tg_message', 'tg:c:123:9'],
  ['https://t.me/name', 'tg_chat', 'tgchat:name'],
  ['https://t.me/name/', 'tg_chat', 'tgchat:name'],
  ['https://t.me/+abc', 'tg_invite', null],
  ['https://t.me/joinchat/abc', 'tg_invite', null],
  ['https://t.me/addstickers/abc', 'tg_invite', null],
  ['https://t.me/name/notnum', 'tg_other', null],
  ['https://t.me/c/123', 'tg_other', null],
  ['https://t.me/s/name/1', 'tg_other', null],
  ['https://t.me/name/123/456/789', 'tg_other', null],
  ['https://t.me/', 'tg_other', null],
];

const DISCORD_CASES = [
  ['https://discord.com/channels/1/2/3', 'discord_message', 'dc:1:2:3'],
  ['https://discordapp.com/channels/1/2/3', 'discord_message', 'dc:1:2:3'],
  ['https://ptb.discord.com/channels/1/2/3', 'discord_message', 'dc:1:2:3'],
  ['https://canary.discord.com/channels/1/2/3', 'discord_message', 'dc:1:2:3'],
  ['https://discord.com/channels/1/2/3/', 'discord_message', 'dc:1:2:3'],
  ['https://discord.com/channels/1/2/3?x=1', 'discord_message', 'dc:1:2:3'],
  ['https://discord.com/channels/1/2', 'discord_other', null],
  ['https://discord.com/channels/@me/2/3', 'discord_other', null],
  ['https://discord.com/invite/abc', 'discord_invite', null],
  ['https://discord.gg/abc', 'discord_invite', null],
  ['https://discord.com/other', 'discord_other', null],
];

const SHORT_CASES = [
  ['https://t.co/abc', 'shortened', 'short:t.co/abc'],
  ['https://bit.ly/XyZ?x=1', 'shortened', 'short:bit.ly/xyz'],
  ['https://www.bit.ly/abc', 'shortened', 'short:www.bit.ly/abc'],
  ['https://goo.gl/abc', 'shortened', 'short:goo.gl/abc'],
  ['https://tinyurl.com/abc', 'shortened', 'short:tinyurl.com/abc'],
  ['https://is.gd/abc', 'shortened', 'short:is.gd/abc'],
  ['https://cutt.ly/abc', 'shortened', 'short:cutt.ly/abc'],
  ['https://t.ly/abc', 'shortened', 'short:t.ly/abc'],
  ['https://rb.gy/abc', 'shortened', 'short:rb.gy/abc'],
];

test('X link table: status forms, hosts, suffixes and canonical keys', () => {
  for (const [raw, expectedKind, expectedKey] of X_CASES) {
    const link = canon(raw);
    assert.ok(link, `expected a link for ${raw}`);
    assert.equal(link.kind, expectedKind, raw);
    assert.equal(link.key, expectedKey, raw);
  }
});

test('host matching is exact and rejects look-alike domains', () => {
  for (const [raw, expectedKind, expectedKey] of HOSTILE_CASES) {
    const link = canon(raw);
    assert.ok(link, `expected a classified link for ${raw}`);
    assert.equal(link.kind, expectedKind, raw);
    assert.equal(link.key, expectedKey, raw);
  }
  assert.equal(parseLink('javascript:alert(1)'), null);
  assert.equal(parseLink('data:text/html,hi'), null);
  assert.equal(parseLink('file:///etc/passwd'), null);
  assert.equal(parseLink('mailto:someone@example.com'), null);
  assert.equal(parseLink('https://'), null);
});

test('X username, host, query, case and trailing slash do not change the key', () => {
  const keys = [
    'https://x.com/alice/status/123',
    'https://twitter.com/bob/status/123?s=20',
    'https://fxtwitter.com/carol/status/123/photo/1',
    'HTTPS://WWW.X.COM/DAVE/STATUS/123#x',
  ].map(key);
  assert.deepEqual(new Set(keys), new Set(['x:123']));
});

test('Telegram link table: message forms and canonical keys', () => {
  for (const [raw, expectedKind, expectedKey] of TELEGRAM_CASES) {
    const link = canon(raw);
    assert.ok(link, `expected a link for ${raw}`);
    assert.equal(link.kind, expectedKind, raw);
    assert.equal(link.key, expectedKey, raw);
  }
});

test('Discord link table: message forms and canonical keys', () => {
  for (const [raw, expectedKind, expectedKey] of DISCORD_CASES) {
    const link = canon(raw);
    assert.ok(link, `expected a link for ${raw}`);
    assert.equal(link.kind, expectedKind, raw);
    assert.equal(link.key, expectedKey, raw);
  }
});

test('shortened link table', () => {
  for (const [raw, expectedKind, expectedKey] of SHORT_CASES) {
    const link = canon(raw);
    assert.ok(link, `expected a link for ${raw}`);
    assert.equal(link.kind, expectedKind, raw);
    assert.equal(link.key, expectedKey, raw);
  }
});

test('stored URLs never keep credentials or fragments', () => {
  const link = canon('https://user:pass@x.com/alice/status/123?x=1#frag');
  assert.equal(link.kind, 'x_status');
  assert.equal(link.url.includes('user'), false);
  assert.equal(link.url.includes('pass'), false);
  assert.equal(link.url.includes('#'), false);
  assert.equal(link.url.includes('?x=1'), true);
});

test('extractLinks reads text, url entities, text_link entities and captions', () => {
  const fromText = extractLinks({
    text: 'go https://x.com/a/status/1 and https://t.me/c/1/2.',
  });
  assert.deepEqual(
    fromText.map((link) => link.key),
    ['x:1', 'tg:c:1:2'],
  );

  const hidden = extractLinks({
    text: 'click here',
    entities: [{ type: 'text_link', offset: 0, length: 10, url: 'https://x.com/a/status/9' }],
  });
  assert.deepEqual(hidden.map((link) => link.key), ['x:9']);

  const hiddenLooksSafe = extractLinks({
    text: 'https://x.com/a/status/9',
    entities: [{ type: 'text_link', offset: 0, length: 24, url: 'https://evil.com/x' }],
  });
  assert.deepEqual(hiddenLooksSafe.map((link) => link.kind), ['other']);

  const visibleLooksSafe = extractLinks({
    text: 'https://evil.com/x',
    entities: [{ type: 'text_link', offset: 0, length: 18, url: 'https://x.com/a/status/9' }],
  });
  assert.deepEqual(visibleLooksSafe.map((link) => link.key), ['x:9']);

  const urlEntity = extractLinks({
    text: 'xx x.com/a/status/7 yy',
    entities: [{ type: 'url', offset: 3, length: 16 }],
  });
  assert.deepEqual(urlEntity.map((link) => link.key), ['x:7']);

  const caption = extractLinks({
    caption: 'caption https://x.com/a/status/5',
    caption_entities: [{ type: 'url', offset: 8, length: 24 }],
  });
  assert.deepEqual(caption.map((link) => link.key), ['x:5']);

  const photo = extractLinks({
    photo: [{ file_id: 'x' }],
    caption: 'https://t.me/c/9/8',
  });
  assert.deepEqual(photo.map((link) => link.key), ['tg:c:9:8']);
});

test('extractLinks handles UTF-16 entity offsets, emoji and duplicate links', () => {
  const text = '😀 https://x.com/a/status/4 and https://x.com/a/status/4';
  const links = extractLinks({
    text,
    entities: [{ type: 'url', offset: 3, length: 24 }],
  });
  assert.deepEqual(links.map((link) => link.key), ['x:4']);

  const emojiBefore = extractLinks({
    text: '😀😀 https://x.com/a/status/4',
    entities: [{ type: 'url', offset: 5, length: 24 }],
  });
  assert.deepEqual(emojiBefore.map((link) => link.key), ['x:4']);
});

test('extractLinks tolerates malformed entities and non-message values', () => {
  assert.deepEqual(extractLinks(null), []);
  assert.deepEqual(extractLinks('text'), []);
  assert.deepEqual(extractLinks({ text: 5, entities: 'no' }), []);
  assert.deepEqual(
    extractLinks({
      text: 'x',
      entities: [
        null,
        { type: 'url', offset: -1, length: 2 },
        { type: 'url', offset: 0, length: 0 },
        { type: 'text_link', offset: 0, length: 1, url: 'not a url' },
      ],
    }),
    [],
  );
});

test('classifyTask uses the exact host family', () => {
  const x = (raw) => canon(raw);
  assert.equal(classifyTask([]), 'unrecognised');
  assert.equal(classifyTask([x('https://x.com/a/status/1')]), 'X');
  assert.equal(classifyTask([x('https://x.com/a/status/1'), x('https://x.com/a')]), 'X');
  assert.equal(classifyTask([x('https://t.me/c/1/2')]), 'CHAT');
  assert.equal(classifyTask([x('https://discord.com/channels/1/2/3')]), 'CHAT');
  assert.equal(classifyTask([x('https://t.me/c/1/2'), x('https://discord.com/channels/1/2/3')]), 'CHAT');
  assert.equal(classifyTask([x('https://t.me/+invite')]), 'CHAT');
  assert.equal(classifyTask([x('https://x.com/a')]), 'X');
  assert.equal(classifyTask([x('https://x.com/a/status/1'), x('https://t.me/c/1/2')]), 'unrecognised');
  assert.equal(classifyTask([x('https://example.com/a')]), 'unrecognised');
  assert.equal(classifyTask([x('https://t.co/abc')]), 'unrecognised');
});

test('qualifying proof rules, including every strictness setting', () => {
  const xStatus = canon('https://x.com/a/status/1');
  const xProfile = canon('https://x.com/a');
  const tgMessage = canon('https://t.me/c/1/2');
  const discordMessage = canon('https://discord.com/channels/1/2/3');
  const tgChat = canon('https://t.me/name');
  const shortened = canon('https://t.co/abc');
  const other = canon('https://example.com/a');
  const invite = canon('https://t.me/+abc');

  assert.equal(isQualifyingProof(xStatus, 'X'), true);
  assert.equal(isQualifyingProof(xStatus, 'CHAT'), false);
  assert.equal(isQualifyingProof(tgMessage, 'X'), false);
  assert.equal(isQualifyingProof(discordMessage, 'CHAT'), true);
  assert.equal(isQualifyingProof(tgMessage, 'CHAT'), true);
  assert.equal(isQualifyingProof(xProfile, 'X'), false);
  assert.equal(isQualifyingProof(xProfile, 'X', { profile_only_x_counts: true }), true);
  assert.equal(isQualifyingProof(tgChat, 'CHAT'), false);
  assert.equal(isQualifyingProof(tgChat, 'CHAT', { bare_chat_link_counts: true }), true);
  assert.equal(isQualifyingProof(shortened, 'X'), false);
  assert.equal(isQualifyingProof(shortened, 'CHAT'), false);
  assert.equal(isQualifyingProof(shortened, 'X', { shortened_links_count: true }), true);
  assert.equal(isQualifyingProof(shortened, 'CHAT', { shortened_links_count: true }), true);
  assert.equal(isQualifyingProof(other, 'X', { shortened_links_count: true }), false);
  assert.equal(isQualifyingProof(invite, 'CHAT', { bare_chat_link_counts: true }), false);
  assert.equal(isQualifyingProof(null, 'X'), false);
});

test('classified link kinds cover orphan material and labels are complete', () => {
  for (const raw of [
    'https://x.com/a/status/1',
    'https://x.com/a',
    'https://t.me/name/1',
    'https://t.me/name',
    'https://t.me/+abc',
    'https://discord.com/channels/1/2/3',
    'https://discord.gg/abc',
    'https://t.co/abc',
  ]) {
    const link = canon(raw);
    assert.equal(isClassifiedKind(link.kind), true, raw);
    assert.equal(typeof LINK_KIND_LABELS[link.kind], 'string', raw);
  }
  assert.equal(isClassifiedKind('other'), false);
});

test('fuzz: parseLink and extractLinks never throw on hostile strings', () => {
  const alphabet = [
    'h', 't', 'p', 's', ':', '/', '.', 'x', 'c', 'o', 'm', 't', 'e', 'a', '0', '1', '9',
    '@', '?', '#', '%', '&', '=', '+', '(', ')', '[', ']', '{', '}', '"', "'", '`', '<',
    '>', ' ', '\n', '\t', '😀', 'é', '\\', '|', '-', '_', '~', ',', ';', '!', 'A', 'Z',
  ];
  let seed = 0x12345678;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const seeds = [
    'https://x.com/a/status/1',
    'https://t.me/c/1/2',
    'https://discord.com/channels/1/2/3',
    'x.com@evil.com',
    'https://x.com.evil.com/u/status/1',
    'text_link',
  ];
  const allowed = new Set([
    'x_status', 'x_profile', 'x_other', 'tg_message', 'tg_chat', 'tg_invite', 'tg_other',
    'discord_message', 'discord_invite', 'discord_other', 'shortened', 'other',
  ]);

  for (let i = 0; i < 5000; i += 1) {
    let value = seeds[next() % seeds.length];
    const edits = next() % 8;
    for (let j = 0; j < edits; j += 1) {
      const at = next() % (value.length + 1);
      const ch = alphabet[next() % alphabet.length];
      value = value.slice(0, at) + ch + value.slice(at);
    }
    assert.doesNotThrow(() => parseLink(value));
    const link = parseLink(value);
    if (link) assert.equal(allowed.has(link.kind), true, value);

    const message = {
      text: value,
      entities: [
        { type: next() % 2 ? 'url' : 'text_link', offset: next() % 10, length: next() % 10 },
        { type: 'bold', offset: 0, length: 3 },
      ],
    };
    assert.doesNotThrow(() => extractLinks(message));
    for (const item of extractLinks(message)) {
      assert.equal(allowed.has(item.kind), true);
    }
  }
});

test('canonicaliseUrl rejects non-http URLs and non-URL objects', () => {
  assert.equal(canonicaliseUrl('https://x.com/a/status/1'), null);
  assert.equal(canonicaliseUrl(new URL('ftp://x.com/a/status/1')), null);
  assert.equal(canonicaliseUrl(new URL('https://x.com/a/status/1')).key, 'x:1');
});

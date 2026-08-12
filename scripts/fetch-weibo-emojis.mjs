import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EMOJI_DIR = path.join(projectRoot, 'frontend', 'public', 'emoji');
const MAP_OUT = path.join(projectRoot, 'frontend', 'src', 'utils', 'weibo-emoji-images.json');

const SOURCE_URL =
  'https://raw.githubusercontent.com/ylw1997/touchFish/main/weibo/src/data/emoji.json';
const SOURCE_FILE = process.env.WEIBO_EMOJI_SOURCE_FILE;
const SECONDARY_SOURCE_URL =
  'https://unpkg.com/weiboticons@1.0.4/weibo_emojis.full.json';
const SECONDARY_SOURCE_FILE = process.env.WEIBO_EMOJI_SECONDARY_SOURCE_FILE;

// The legacy `convert_emoji=1` response format uses the old emimage filename
// directly (for example `[/ee8c92.png]`) instead of the phrase in emoji.json.
// Keep these entries in the same generated map so the local asset is
// reproducible when this script is run again.
const LEGACY_FILE_EMOJIS = [
  {
    code: '/ee8c92.png',
    url: 'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee8c92.png',
    filename: 'ee8c92.png',
  },
];

const CONCURRENCY = 16;

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'weibo-emoji-fetcher' } });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function readEmojiList() {
  if (SOURCE_FILE) {
    console.log(`reading list from ${SOURCE_FILE}`);
    return JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
  }
  console.log(`fetching list from ${SOURCE_URL}`);
  return fetchJson(SOURCE_URL);
}

async function readSecondaryEmojiList() {
  // The checked-in map includes this legacy registry, so it must remain part
  // of normal regeneration. Set WEIBO_EMOJI_INCLUDE_SECONDARY=0 only when a
  // deliberately small primary-only pack is needed (for example in an
  // offline fixture); otherwise read the local override or fetch the public
  // registry URL above.
  if (process.env.WEIBO_EMOJI_INCLUDE_SECONDARY === '0') return [];

  const payload = SECONDARY_SOURCE_FILE
    ? JSON.parse(fs.readFileSync(SECONDARY_SOURCE_FILE, 'utf8'))
    : await fetchJson(SECONDARY_SOURCE_URL);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('secondary emoji source must be an object mapping phrases to URLs');
  }
  return Object.entries(payload).map(([phrase, url]) => ({ phrase, url }));
}

async function download(url, dest, attempts = 3) {
  if (fs.existsSync(dest)) return { skipped: true };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'weibo-emoji-fetcher' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      return { bytes: buf.length };
    } catch (err) {
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw new Error('unreachable');
}

async function pool(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: limit }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item) await fn(item);
    }
  });
  await Promise.all(workers);
}

fs.mkdirSync(EMOJI_DIR, { recursive: true });

const list = await readEmojiList();
console.log(`list entries: ${list.length}`);
const secondaryList = await readSecondaryEmojiList();
if (secondaryList.length > 0) {
  console.log(`secondary list entries: ${secondaryList.length}`);
}

const map = {};
const seenPhrase = new Set();
const seenFilename = new Set();
const targets = [];
for (const entry of list) {
  const phrase = entry.phrase;
  const url = entry.url;
  if (!phrase || !url) continue;
  const code = phrase.replace(/^\[/, '').replace(/\]$/, '');
  const filename = decodeURIComponent(new URL(url, 'https://face.t.sinajs.cn').pathname.split('/').pop() ?? '');
  if (!filename) continue;
  const localUrl = `/emoji/${filename}`;
  if (!seenPhrase.has(code)) {
    seenPhrase.add(code);
    map[code] = localUrl;
  }
  if (!seenFilename.has(filename)) {
    seenFilename.add(filename);
    targets.push({ url, filename });
  }
}
for (const entry of secondaryList) {
  const phrase = entry.phrase;
  const url = entry.url;
  if (!phrase || typeof url !== 'string' || !url) continue;
  const code = phrase.replace(/^\[/, '').replace(/\]$/, '');
  const filename = decodeURIComponent(new URL(url, 'https://img.t.sinajs.cn').pathname.split('/').pop() ?? '');
  if (!filename) continue;
  const localUrl = `/emoji/${filename}`;
  // TouchFish is the authoritative current set: a duplicate phrase keeps
  // its existing image, while new phrases are added from the secondary
  // legacy registry.
  if (!seenPhrase.has(code)) {
    seenPhrase.add(code);
    map[code] = localUrl;
  }
  // Keep one download target per filename. When both registries reference
  // the same name, the primary URL wins deterministically.
  if (!seenFilename.has(filename)) {
    seenFilename.add(filename);
    targets.push({ url, filename });
  }
}
for (const entry of LEGACY_FILE_EMOJIS) {
  const localUrl = `/emoji/${entry.filename}`;
  if (!seenPhrase.has(entry.code)) {
    seenPhrase.add(entry.code);
    map[entry.code] = localUrl;
  }
  if (!seenFilename.has(entry.filename)) {
    seenFilename.add(entry.filename);
    targets.push({ url: entry.url, filename: entry.filename });
  }
}
// Preserve a stable filename alias for resources that are only reachable via
// a duplicate phrase (the source currently has two distinct images named
// `[冲刺]`). These aliases let the parser render `[/filename.png]` without
// exposing duplicate phrase entries in the picker.
const mappedUrls = new Set(Object.values(map));
for (const filename of seenFilename) {
  const localUrl = `/emoji/${filename}`;
  if (mappedUrls.has(localUrl)) continue;
  map[`/${filename}`] = localUrl;
  mappedUrls.add(localUrl);
}
console.log(`unique phrases and aliases: ${Object.keys(map).length}`);

let ok = 0;
let skipped = 0;
const failed = [];
await pool(targets, CONCURRENCY, async ({ url, filename }) => {
  try {
    const { skipped: wasSkipped } = await download(url, path.join(EMOJI_DIR, filename));
    if (wasSkipped) skipped += 1;
    else ok += 1;
  } catch (err) {
    failed.push({ url, error: String(err.message ?? err) });
  }
});
console.log(`downloaded: ${ok}, already present: ${skipped}, failed: ${failed.length}`);
for (const f of failed) console.log(`  FAIL ${f.url}: ${f.error}`);

if (failed.length > 0) throw new Error(`${failed.length} emoji downloads failed`);

fs.writeFileSync(MAP_OUT, `${JSON.stringify(map, null, 2)}\n`);
console.log(`wrote ${MAP_OUT} (${Object.keys(map).length} entries)`);

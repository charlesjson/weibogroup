import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EMOJI_DIR = path.join(projectRoot, 'frontend', 'public', 'emoji');
const MAP_OUT = path.join(projectRoot, 'frontend', 'src', 'utils', 'weibo-emoji-images.json');

const SOURCE_URL =
  'https://raw.githubusercontent.com/ylw1997/touchFish/main/weibo/src/data/emoji.json';

const CONCURRENCY = 16;

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'weibo-emoji-fetcher' } });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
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

console.log(`fetching list from ${SOURCE_URL}`);
const list = await fetchJson(SOURCE_URL);
console.log(`list entries: ${list.length}`);

const map = {};
const seenPhrase = new Set();
const targets = [];
for (const entry of list) {
  const phrase = entry.phrase;
  const url = entry.url;
  if (!phrase || !url) continue;
  const code = phrase.replace(/^\[/, '').replace(/\]$/, '');
  if (seenPhrase.has(code)) continue;
  seenPhrase.add(code);
  const filename = url.split('/').pop();
  const localUrl = `/emoji/${filename}`;
  map[code] = localUrl;
  targets.push({ url, filename });
}
console.log(`unique phrases: ${Object.keys(map).length}`);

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

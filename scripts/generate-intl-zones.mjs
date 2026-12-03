// Rebuild the shipped rule archive without consulting /usr/share/zoneinfo or
// GOROOT. See scripts/icu/README.md for pinned inputs, licenses and verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const { node, icu, tz } = process.versions;
assert.deepEqual([node, icu, tz], ['26.13.1', '78.3', '2026a']);
assert.match(execFileSync('zic', ['--version'], { encoding: 'utf8' }), /\b2026f\s*$/);
const out = fileURLToPath(new URL('../internal/workerconfig/', import.meta.url));
function input(file, digest) {
  const path = fileURLToPath(new URL('./icu/' + file, import.meta.url));
  const text = readFileSync(path, 'utf8');
  assert.equal(createHash('sha256').update(text).digest('hex'), digest, file);
  return { path, text };
}
const iana = input('tzdata2026a.zi', 'a3524afb1ad642b919ee40ebc09085c004f013b6343b6264ad7feabd26d75962');
const supplement = input('icuzones', 'c71c3ee4c0d99d5e8eb4692817cd29f449722b738f5b949777c754d6481379d9');
const candidates = new Set(Intl.supportedValuesOf('timeZone'));
for (const text of [iana.text, supplement.text]) {
  for (const line of text.split('\n')) {
    const [kind, name, alias] = line.trim().split(/\s+/);
    if (kind === 'L' || kind === 'Link') candidates.add(alias);
    if (kind === 'Z' || kind === 'Zone') candidates.add(name);
  }
}
const tmp = mkdtempSync(join(tmpdir(), 'wg-icu-zones-'));
try {
  // ICU's SystemV rules supplement IANA rearguard rules. Other ICU aliases
  // are resolved by the reference Intl implementation below.
  const systemV = supplement.text
    .split('\n')
    .filter((l) => /^(?:Rule\s+SystemV\s|Zone\s+SystemV\/|\s+[-+]\d)/.test(l));
  execFileSync('zic', ['-b', 'fat', '-d', tmp, iana.path, '-'], { input: systemV.join('\n') + '\n' });
  const lines = [],
    targets = new Set();
  for (const name of [...candidates].sort()) {
    let rule;
    try {
      rule = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
    } catch (err) {
      if (err instanceof RangeError) continue;
      throw err;
    }
    targets.add(rule);
    lines.push(name === rule ? name : name + '\t' + rule);
  }
  const zip = new JSZip();
  for (const rule of [...targets].sort()) {
    zip.file(rule, readFileSync(join(tmp, rule)), {
      date: new Date('1980-01-01T00:00:00Z'),
      createFolders: false,
    });
  }
  writeFileSync(
    join(out, 'intl-zones.zip'),
    await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }),
  );
  writeFileSync(join(out, 'zone-names.txt'), lines.join('\n') + '\n');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

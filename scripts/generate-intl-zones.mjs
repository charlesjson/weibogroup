// Candidate identifiers come from Go's IANA tzdata and the pinned ICU
// supplement. The released Node runtime decides acceptance and resolved names.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { node, icu, tz } = process.versions;
assert.deepEqual([node, icu, tz], ['26.13.1', '78.3', '2026a']);
const out = fileURLToPath(new URL('../internal/workerconfig/', import.meta.url));
// https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/tools/tzcode/icuzones
const supplement = readFileSync(new URL('./icu/icuzones', import.meta.url), 'utf8');
assert.equal(
  createHash('sha256').update(supplement).digest('hex'),
  'c71c3ee4c0d99d5e8eb4692817cd29f449722b738f5b949777c754d6481379d9',
);
const goRoot = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim();
const goZones = new Set(
  execFileSync('unzip', ['-Z1', join(goRoot, 'lib/time/zoneinfo.zip')], { encoding: 'utf8' })
    .trimEnd()
    .split('\n'),
);
const candidates = new Set([...goZones, ...Intl.supportedValuesOf('timeZone')]);
const rules = [];
for (const line of supplement.split('\n')) {
  const [kind, name, alias] = line.trim().split(/\s+/);
  if (kind === 'Link') candidates.add(alias);
  if (kind === 'Zone') candidates.add(name);
  // ICU retains SystemV rule histories that are absent from current IANA tzdb.
  if (/^(?:Rule\s+SystemV\s|Zone\s+SystemV\/|\s+[-+]\d)/.test(line)) rules.push(line);
}
const tmp = mkdtempSync(join(tmpdir(), 'wg-icu-zones-'));
try {
  execFileSync('zic', ['-b', 'fat', '-d', tmp, '-'], { input: rules.join('\n') + '\n' });
  const lines = [];
  for (const name of [...candidates].sort()) {
    let rule;
    try {
      rule = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
    } catch (err) {
      if (err instanceof RangeError) continue;
      throw err;
    }
    if (!goZones.has(rule)) {
      assert.ok(rule.startsWith('SystemV/'), 'missing rules for ' + rule);
      mkdirSync(join(out, 'icu-zones/SystemV'), { recursive: true });
      copyFileSync(join(tmp, rule), join(out, 'icu-zones', rule));
    }
    lines.push(name === rule ? name : name + '\t' + rule);
  }
  writeFileSync(join(out, 'zone-names.txt'), lines.join('\n') + '\n');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

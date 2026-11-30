import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const migrationsDir: string = path.resolve('drizzle-pg');
const metaDir: string = path.join(migrationsDir, 'meta');

test('migration journal is monotonic, contiguous and backed by current metadata', () => {
  const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; when: number; tag: string }>;
  };
  let previousWhen: number = -Infinity;
  for (const [position, entry] of journal.entries.entries()) {
    assert.equal(entry.idx, position);
    assert.ok(entry.when > previousWhen, `${entry.tag} timestamp must increase`);
    assert.ok(fs.existsSync(path.join(migrationsDir, `${entry.tag}.sql`)), `${entry.tag}.sql must exist`);
    previousWhen = entry.when;
  }
  const latest: { idx: number; when: number; tag: string } = journal.entries.at(-1)!;
  const latestName: string = `${String(latest.idx).padStart(4, '0')}_snapshot.json`;
  const latestSnapshot = JSON.parse(fs.readFileSync(path.join(metaDir, latestName), 'utf8')) as {
    prevId: string;
    tables: Record<string, unknown>;
  };
  const previousName: string = fs
    .readdirSync(metaDir)
    .filter((name) => /^\d{4}_snapshot\.json$/.test(name) && name < latestName)
    .sort()
    .at(-1)!;
  const previousSnapshot = JSON.parse(fs.readFileSync(path.join(metaDir, previousName), 'utf8')) as {
    id: string;
  };
  assert.equal(latestSnapshot.prevId, previousSnapshot.id);
  assert.ok(
    Object.keys(latestSnapshot.tables).length >= 30,
    'latest snapshot must describe the complete schema',
  );
  assert.equal(fs.existsSync(path.join(metaDir, '_journal.json.tmp')), false);
});

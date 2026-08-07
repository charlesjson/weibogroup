import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(projectRoot, 'drizzle-pg');
const metaDir = path.join(migrationsDir, 'meta');

export function checkMigrations() {
  const journalPath = path.join(metaDir, '_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  const entries = journal.entries ?? [];
  if (entries.length === 0) throw new Error('migration journal is empty');

  let previousWhen = -Infinity;
  const tags = new Set();
  for (let position = 0; position < entries.length; position += 1) {
    const entry = entries[position];
    if (entry.idx !== position) {
      throw new Error(`migration idx must be contiguous: expected ${position}, got ${entry.idx}`);
    }
    if (!Number.isFinite(entry.when) || entry.when <= previousWhen) {
      throw new Error(`migration timestamps must increase strictly at ${entry.tag}`);
    }
    if (tags.has(entry.tag)) throw new Error(`duplicate migration tag: ${entry.tag}`);
    tags.add(entry.tag);
    const sqlPath = path.join(migrationsDir, `${entry.tag}.sql`);
    if (!fs.existsSync(sqlPath)) throw new Error(`missing migration SQL: ${path.relative(projectRoot, sqlPath)}`);
    previousWhen = entry.when;
  }

  const numberedSql = fs.readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .map((name) => name.slice(0, -4));
  for (const tag of numberedSql) {
    if (!tags.has(tag)) throw new Error(`migration SQL is not registered in journal: drizzle-pg/${tag}.sql`);
  }

  const snapshots = fs.readdirSync(metaDir)
    .filter((name) => /^\d{4}_snapshot\.json$/.test(name))
    .sort();
  const latest = entries.at(-1);
  const expectedSnapshot = `${String(latest.idx).padStart(4, '0')}_snapshot.json`;
  if (!snapshots.includes(expectedSnapshot)) {
    throw new Error(`latest migration snapshot is missing: drizzle-pg/meta/${expectedSnapshot}`);
  }

  const latestSnapshot = JSON.parse(fs.readFileSync(path.join(metaDir, expectedSnapshot), 'utf8'));
  const previousSnapshotName = snapshots.filter((name) => name < expectedSnapshot).at(-1);
  if (previousSnapshotName) {
    const previousSnapshot = JSON.parse(fs.readFileSync(path.join(metaDir, previousSnapshotName), 'utf8'));
    if (latestSnapshot.prevId !== previousSnapshot.id) {
      throw new Error(`${expectedSnapshot} prevId does not match ${previousSnapshotName}`);
    }
  }
  if (Object.keys(latestSnapshot.tables ?? {}).length === 0) {
    throw new Error(`${expectedSnapshot} does not contain any tables`);
  }
  if (fs.existsSync(path.join(metaDir, '_journal.json.tmp'))) {
    throw new Error('stale drizzle-pg/meta/_journal.json.tmp must not be committed');
  }
  return { migrations: entries.length, latest: latest.tag, snapshots: snapshots.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkMigrations();
  console.log(`Migration metadata OK: ${result.migrations} migrations, latest ${result.latest}`);
}

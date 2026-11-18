import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkMigrations } from './check-migrations.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const journalPath = path.join(projectRoot, 'drizzle-pg', 'meta', '_journal.json');
const before = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
const beforeCount = before.entries.length;
const binary = path.join(
  projectRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'drizzle-kit.cmd' : 'drizzle-kit',
);
const result = spawnSync(binary, ['generate'], { cwd: projectRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const after = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
let previousWhen = before.entries.at(-1)?.when ?? -Infinity;
let changed = false;
for (let index = beforeCount; index < after.entries.length; index += 1) {
  const entry = after.entries[index];
  if (!Number.isFinite(entry.when) || entry.when <= previousWhen) {
    entry.when = previousWhen + 1;
    changed = true;
  }
  previousWhen = entry.when;
}
if (changed) fs.writeFileSync(journalPath, JSON.stringify(after, null, 2) + '\n');
checkMigrations();

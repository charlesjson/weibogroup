import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Only these generated roots may be considered by this command. The CLI does
 * not accept a path argument; `root` is exposed solely for isolated tests.
 */
export const CLEAN_ROOTS = Object.freeze(['dist', 'public', 'test-results', 'playwright-report']);

function isSymlinkOrMissing(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function isDirectory(target) {
  try {
    return fs.lstatSync(target).isDirectory();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Return regular files below an allowlisted generated root. Directories are
 * intentionally retained. Symlinks encountered while collecting are skipped;
 * apply re-checks each path component before unlinking.
 */
function collectGeneratedFiles(root, relativeRoot, files) {
  const directory = path.join(root, relativeRoot);
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || isSymlinkOrMissing(directory)) return;
    throw error;
  }
  for (const entry of entries) {
    const relativePath = path.join(relativeRoot, entry.name);
    const absolutePath = path.join(root, relativePath);
    // Dirent type information can be stale; lstat is the final symlink check.
    let stat;
    try {
      stat = fs.lstatSync(absolutePath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectGeneratedFiles(root, relativePath, files);
    } else if (stat.isFile()) {
      files.push(relativePath);
    }
  }
}

/**
 * Re-check every path component immediately before an unlink. This handles
 * the common plan→apply replacement where an allowlisted directory is swapped
 * for a symlink. Node does not expose an atomic openat2-style primitive here,
 * so callers should avoid concurrent workspace rewrites while cleaning.
 */
function isSafeRegularFile(root, relativePath) {
  const resolvedRoot = path.resolve(root);
  const segments = relativePath.split(path.sep).filter(Boolean);
  let current = resolvedRoot;
  try {
    const rootStat = fs.lstatSync(current);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (index < segments.length - 1) {
        if (!stat.isDirectory()) return false;
      } else if (!stat.isFile()) {
        return false;
      }
    }
    return segments.length > 0;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Compute the exact files that a cleanup would remove. The result is relative
 * to `root`, stable-sorted for readable dry-run output and deterministic tests.
 */
export function listCleanupTargets(root = process.cwd()) {
  const files = [];
  for (const relativeRoot of CLEAN_ROOTS) {
    const absoluteRoot = path.join(root, relativeRoot);
    if (!isDirectory(absoluteRoot) || isSymlinkOrMissing(absoluteRoot)) continue;
    collectGeneratedFiles(root, relativeRoot, files);
  }
  return files.sort();
}

/**
 * Plan or apply the fixed cleanup. By default this is a dry-run; only an
 * explicit `apply: true` permits unlinking files.
 */
export function cleanWorkspace({ root = process.cwd(), apply = false, beforeApply } = {}) {
  const targets = listCleanupTargets(root);
  if (apply) {
    // This hook is intentionally an API-only test seam; the CLI never passes
    // it. It lets tests model a directory replacement between plan and apply.
    if (typeof beforeApply === 'function') beforeApply(targets.slice(), root);
    for (const relativePath of targets) {
      if (!isSafeRegularFile(root, relativePath)) continue;
      fs.unlinkSync(path.join(root, relativePath));
    }
  }
  return { apply, targets };
}

function main(argv) {
  const unknown = argv.filter((argument) => argument !== '--apply');
  if (unknown.length > 0) {
    console.error('Usage: npm run clean -- [--apply]');
    process.exitCode = 2;
    return;
  }
  const apply = argv.includes('--apply');
  const result = cleanWorkspace({ apply });
  if (result.targets.length === 0) {
    console.log(
      apply
        ? 'Workspace cleanup applied; nothing to remove.'
        : 'Workspace cleanup dry-run; nothing to remove.',
    );
    return;
  }
  console.log(
    `${apply ? 'Workspace cleanup applied' : 'Workspace cleanup dry-run'} (${result.targets.length} file${result.targets.length === 1 ? '' : 's'}):`,
  );
  for (const target of result.targets) console.log(`  ${apply ? 'removed' : 'would remove'} ${target}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}

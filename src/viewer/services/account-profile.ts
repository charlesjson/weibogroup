import { lstat, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export class UnsafeProfilePathError extends Error {
  constructor(readonly profileDir: string, readonly rootDir: string) {
    super('profile directory is outside the configured profiles root');
    this.name = 'UnsafeProfilePathError';
  }
}

function isInsideRoot(rootDir: string, targetDir: string): boolean {
  const relation = relative(rootDir, targetDir);
  return relation !== '' && relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}

/**
 * Permanently remove one account profile without ever traversing outside the
 * configured profile volume. Missing directories are treated as already clean.
 */
export async function removeAccountProfileDirectory(profileDir: string, profilesRootDir: string): Promise<boolean> {
  const root = resolve(profilesRootDir);
  const target = resolve(profileDir);
  if (!isInsideRoot(root, target)) throw new UnsafeProfilePathError(profileDir, profilesRootDir);
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  await rm(target, { recursive: true, force: true });
  return true;
}

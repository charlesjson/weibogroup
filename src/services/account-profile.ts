import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export class UnsafeProfilePathError extends Error {
  constructor(
    readonly profileDir: string,
    readonly rootDir: string,
  ) {
    super('profile directory is outside the configured profiles root');
    this.name = 'UnsafeProfilePathError';
  }
}

export interface StagedProfileDirectory {
  originalDir: string;
  stagedDir: string;
}

function isInsideRoot(rootDir: string, targetDir: string): boolean {
  const relation: string = relative(rootDir, targetDir);
  return relation !== '' && relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}

function safeProfilePath(profileDir: string, profilesRootDir: string): { root: string; target: string } {
  const root: string = resolve(profilesRootDir);
  const target: string = resolve(profileDir);
  if (!isInsideRoot(root, target)) throw new UnsafeProfilePathError(profileDir, profilesRootDir);
  return { root, target };
}

async function stagedProfileDirectories(target: string): Promise<string[]> {
  const parent: string = dirname(target);
  const prefix: string = `${basename(target)}.deleting-`;
  let names: string[];
  try {
    names = await readdir(parent);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.startsWith(prefix))
    .sort()
    .reverse()
    .map((name) => join(parent, name));
}

/**
 * Recover the durable rename left by a viewer crash whose database transaction
 * rolled back. Callers must already own the account lease and have a live
 * account row before exposing the profile to Chromium.
 */
export async function restoreStagedAccountProfile(
  profileDir: string,
  profilesRootDir: string,
): Promise<boolean> {
  const { target }: ReturnType<typeof safeProfilePath> = safeProfilePath(profileDir, profilesRootDir);
  try {
    await lstat(target);
    return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const [candidate, ...obsolete]: string[] = await stagedProfileDirectories(target);
  if (!candidate) return false;
  await rename(candidate, target);
  await Promise.all(obsolete.map((path) => rm(path, { recursive: true, force: true })));
  return true;
}

/** Remove crash leftovers before a new owner installs or claims this path. */
export async function discardStagedAccountProfiles(
  profileDir: string,
  profilesRootDir: string,
): Promise<number> {
  const { target }: ReturnType<typeof safeProfilePath> = safeProfilePath(profileDir, profilesRootDir);
  const staged: string[] = await stagedProfileDirectories(target);
  await Promise.all(staged.map((path) => rm(path, { recursive: true, force: true })));
  return staged.length;
}

/** Atomically hide a profile path while the caller holds the account purge claim. */
export async function stageAccountProfileDirectory(
  profileDir: string,
  profilesRootDir: string,
): Promise<StagedProfileDirectory | undefined> {
  const { target }: ReturnType<typeof safeProfilePath> = safeProfilePath(profileDir, profilesRootDir);
  try {
    await lstat(target);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A previous purge may have died after rename but before its DB transaction
    // settled. This route holds the lease and a locked live account row, so the
    // tombstone represents the same account and can be restored before restaging.
    if (!(await restoreStagedAccountProfile(profileDir, profilesRootDir))) return undefined;
  }
  try {
    await lstat(target);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const stagedDir: string = `${target}.deleting-${Date.now()}-${randomUUID()}`;
  await rename(target, stagedDir);
  return { originalDir: target, stagedDir };
}

export async function discardStagedProfileDirectory(staged: StagedProfileDirectory): Promise<void> {
  await rm(staged.stagedDir, { recursive: true, force: true });
}

export async function restoreStagedProfileDirectory(staged: StagedProfileDirectory): Promise<void> {
  await rename(staged.stagedDir, staged.originalDir);
}

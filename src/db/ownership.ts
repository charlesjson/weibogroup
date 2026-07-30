export const BOOTSTRAP_OWNER_ID = 'legacy-owner';

/**
 * Compatibility path for deployment-wide workers and pre-tenant tests.
 * Request-facing writes must always pass an authenticated owner explicitly.
 * Database columns have no default, so bypassing repositories fails closed.
 */
export function ownerOrBootstrap(ownerUserId: string | undefined): string {
  return ownerUserId ?? BOOTSTRAP_OWNER_ID;
}

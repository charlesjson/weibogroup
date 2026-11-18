export type AccountGroupScopeResult =
  | { ok: true; accountId?: string; groupId?: string }
  | { ok: false; code: 'ACCOUNT_ID_REQUIRED'; error: string };

/** Validate the cross-field invariant shared by account/group query routes. */
export function parseAccountGroupScope(accountId?: string, groupId?: string): AccountGroupScopeResult {
  if (groupId && !accountId) {
    return {
      ok: false,
      code: 'ACCOUNT_ID_REQUIRED',
      error: 'accountId is required when groupId is provided',
    };
  }
  return { ok: true, accountId, groupId };
}

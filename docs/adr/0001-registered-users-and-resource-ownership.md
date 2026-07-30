# ADR 0001: Registered users and direct resource ownership

- **Status:** Accepted
- **Date:** 2026-07-30

## Context

Before the registered-user migration, the application had one deployment-wide
`ADMIN_TOKEN`. Viewer and
management traffic share a signed cookie derived from that secret, while Weibo
accounts, AI API tokens and notification configuration are global rows. Adding
self-contained registered users without ownership at the data layer would turn
every account ID, channel ID and rule ID into an IDOR boundary.

## Decision

1. Add username/password **Application Users** and database-backed opaque
   **Browser Sessions**. Viewer and `/api/admin` use the same session identity.
2. Use direct `owner_user_id` ownership rather than organizations/workspaces.
   The requested model is one person's private accounts and rules; team sharing
   is not introduced speculatively.
3. Scope Weibo Accounts, onboarding sessions, AI API Tokens, Notification
   Channels, targets, grants, auth codes, Monitoring Rules, push jobs and
   activity logs to an owner. Message/history data inherits ownership from its
   Weibo Account.
4. Enforce ownership in repository/query interfaces, with route checks as a
   useful error boundary rather than the final security invariant.
5. Keep Weibo Account IDs globally exclusive. Supporting the same upstream
   Weibo login in multiple tenants would require independent profile/session
   lifecycle semantics and is outside this change.
6. Upgrade existing installations through a pending Bootstrap Administrator.
   The first registered user receives the `admin` role. Existing rows are
   assigned to that user. Because the supported deployment is an intranet,
   first registration requires only permanent username/password credentials;
   a database row lock serializes concurrent attempts so exactly one caller
   activates the administrator.
7. Subsequent self-registration is deployment-configurable and enabled by
   default for the supported intranet environment. Operators may explicitly
   set `registrationEnabled=false` when every later user must be created by an
   administrator.
8. API Tokens belong to users. Token authentication establishes the same owner
   identity as browser login, but remains a separate audited credential type.
9. Administrators may manage the lifecycle of other Application Users: create,
   rename, change role/status, reset passwords and revoke Browser Sessions.
   Lifecycle authority is separate from resource ownership and does not bypass
   owner predicates. User deletion is excluded; disablement preserves foreign
   keys and audit history. The acting administrator cannot mutate themselves
   through this management surface.

## Consequences

- Existing single-user data is preserved and claimed by the first owner.
- All global analytics and discovery queries must become owner-scoped, not just
  account-detail mutations.
- Background collectors/matchers/workers continue to process all owners, while
  request-facing repository adapters require an owner identity.
- WebSocket connections retain the session hash from their authenticated
  handshake and revalidate it before private event delivery; revocation is not
  limited to subsequent HTTP requests.
- The migration uses owner defaults only for the one-time historical backfill,
  then drops them. Repository compatibility helpers make legacy/system intent
  explicit while direct owner-less SQL writes fail closed.
- `ADMIN_TOKEN` and `adminToken` are removed from runtime configuration and
  Compose. Browser sessions remain independently revocable without rotating
  deployment configuration.
- Administrators can stop another user's browser and AI access without deleting
  that user's data. Re-enabling the user restores eligibility for unrevoked AI
  Tokens, while revoked Browser Sessions require a fresh login.
- A future organization/team model will require an explicit migration from
  direct ownership rather than being partially encoded now.

# Task: Human-readable whitelist grant display

## Goal
The whitelist page prints raw IDs (`-5459160115 / 8258536521`), which are
opaque. Show group chat names / user nicknames where known, with typed
fallbacks (群组/私聊 + id) where not.

## Background (anchors)
- Grant chip renders `{{ grant.chatId }} / {{ grant.userId || 'chat' }}` —
  `frontend/src/admin/telegram/NotifyPhase1.vue:~795`.
- `GrantRow` already has `chatType`, `displayName`, `userName` —
  `frontend/src/admin/telegram/model.ts:34`; bot-paired grants populate them
  (`src/services/telegram/binding.ts:80`), manual admin adds don't.
- Push targets for the same channel are already loaded (`targets` ref) and
  carry backfilled `displayName` — usable as a name fallback for group chats.
- `model.ts` is the designated home for unit-testable formatting helpers and
  already imports `translate`.

## Implementation
- [x] `model.ts`: `grantChatLabel(grant, fallbackName?)` + `grantScopeLabel(grant)`
      (bot `/grant` stores userId as userName — treated as unnamed).
- [x] `NotifyPhase1.vue`: `targetNameByChatId` computed; labels used in the
      grant chip, the whitelist-overview headline, and the delete confirm.
- [x] i18n en/zh: grantKindGroup, grantKindPrivate, grantScopeChat, grantScopeUser.
- [x] e2e: new "grants show names and typed fallbacks" test; nameless group
      grant added to mock; overview test scoped to the named chip.

## Verification
- [x] `npm run typecheck` — clean
- [x] full e2e: 35 pass (one new test); only the 3 known pre-existing
      failures remain (admin-operations ×2, viewer.spec.ts:63)
- [x] Screenshot sent to user

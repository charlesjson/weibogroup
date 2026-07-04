# Admin modal refactor plan

> Status updated 2026-07-05: implementation resumed by user request. The
> checklist below is now active again; shared notification-center row types
> remain in `frontend/src/admin/telegram/model.ts`.

## Implementation progress

- [x] Phase 1 — shared `ModalDialog.vue` added; `npm run typecheck` and
  `npx playwright test e2e/notify-center.spec.ts` pass.
- [x] Phase 2 — channels form → modal; `npm run typecheck` and
  `npx playwright test e2e/notify-center.spec.ts` pass.
- [x] Phase 3 — rules form + import → modals; `npm run typecheck` and
  `npx playwright test e2e/notify-center.spec.ts` pass.
- [x] Phase 4 — whitelist grant + auth-code → modals; `npm run typecheck` and
  `npx playwright test e2e/notify-center.spec.ts` pass.
- [x] Scope addendum — push-target add input → modal by latest user request;
  same checks pass.
- [x] Final checks — `npm run typecheck`, `npm run build`, `npm test`, and
  `npx playwright test e2e/notify-center.spec.ts` pass.

## Background understanding

The admin console (`frontend/admin.html` → `frontend/src/admin/AdminApp.vue`) mixes
two form styles today:

- **Pop-up dialogs already exist** for two flows:
  - `frontend/src/admin/AddAccountModal.vue` — overlay + dialog with its own scoped
    CSS (`.modal-overlay` / `.modal`), `role="dialog"`, `aria-modal`, click-outside
    close, opened from `AdminApp.vue:347` via an `open` prop + `close` emit.
  - `frontend/src/admin/UserProfileModal.vue` — a second, independent implementation
    (`.modal-backdrop` / `.modal-box`, UserProfileModal.vue:70-79).
  There is **no shared modal component**; each dialog duplicates overlay markup,
  ARIA wiring, and CSS.
- **Dense inline forms** live in the notification center,
  `frontend/src/admin/telegram/NotifyPhase1.vue` (~900 lines, one component, five
  tab sections). Each section renders its create/edit form as rows of inputs
  stacked *above* the data list, which crowds the list and makes edit state
  (prefilled form far from the row being edited) hard to notice:
  - **Channels** form: label / token / applicationId / apiBase / defaultTarget /
    remarks + save & cancel (template around NotifyPhase1.vue:678-711). Create and
    edit share the form via `editingChannelId` + `editChannel()` + `saveChannel()`.
  - **Rules** form: target / name / matchType selects, keywords + template
    textareas, 4 source filters, 4 push-strategy fields (NotifyPhase1.vue:791-821),
    driven by `editingRuleId` + `editRule()` + `saveRule()` (script :559-588).
  - **Rules import**: textarea + preview/apply buttons + preview list
    (NotifyPhase1.vue:822-832).
  - **Whitelist** section stacks two entry rows: grant add (`addGrant()`) and
    auth-code generation (`createAuthCode()`) (NotifyPhase1.vue:746-762).
- The jobs page has a compact single-row toolbar form,
  `frontend/src/admin/jobs/BackfillForm.vue` (`.start-bar`) — it reads as a
  toolbar, not a crowding form.
- Styling: notification-center form controls use `tg-input` / `tg-btn` classes from
  `frontend/src/admin/telegram/telegram.css`. Design language is 方案 D
  “Reading Room” (paper/ink/cinnabar, CSS vars `--color-panel/-line/-ink/-accent`),
  which both existing modals already follow.
- Tests: `frontend/e2e/notify-center.spec.ts` (7 tests) exercises the inline forms
  directly — channel edit tests click row buttons then use placeholders
  (`渠道名称`, `Bot Token（留空则保持不变）`) and buttons (`更新渠道`, `添加渠道`).
  Mocks live in `frontend/e2e/support/mock-api.ts`. These tests will need to open
  the modal first after conversion.
- i18n: two locales only — `frontend/src/i18n/locales/en.ts` and `zh-CN.ts`, keys
  under `admin.ui.telegram.phase1.*`. Any new modal titles/buttons need keys in
  both.
- Backend: **no changes needed**. All create/update endpoints
  (`src/viewer/routes/notify.ts`) are already wired to the existing form handlers,
  which must be reused as-is.

## Goals

1. A single reusable modal dialog component for the admin console, matching the
   Reading Room design language and the a11y behavior AddAccountModal already has
   (overlay click-to-close, Escape to close, `role="dialog"`, `aria-modal`,
   labelled title, ✕ button).
2. Convert the notification-center data-entry forms to pop-up forms opened on
   demand:
   - Channel create ("添加渠道" opens empty modal) and channel edit (row "编辑"
     opens prefilled modal).
   - Rule create/edit (same pattern; the big rule form moves into the modal).
   - Rule import (textarea + preview moves into its own modal).
   - Whitelist: grant add and auth-code generation each open from a button into a
     small modal.
3. Lists become the primary content of each section; each section header gains a
   primary "add" button that opens the corresponding modal.
4. All existing behavior is preserved: same payloads, same validation guards, same
   masked-token semantics (channel edit modal starts with an empty token input =
   keep current token), same `run()`/feedback handling, same reload calls.

## Non-goals

- No backend/API changes of any kind.
- No changes to business logic in `NotifyPhase1.vue` script functions
  (`saveChannel`, `saveRule`, `addGrant`, `createAuthCode`, `previewImport`,
  `applyImport`, …) beyond adding modal open/close state around them.
- `BackfillForm.vue` stays an inline toolbar (it is a one-row launcher, not a
  crowding form).
- The tiny single-input forms stay inline: keyword-alert add (KeywordStats),
  export panel. Push-target add was originally in this bucket, but the latest
  user request explicitly broadened the notification-center scope, so it is now
  converted to a modal too.
- No redesign of `AddAccountModal.vue`'s multi-step onboarding flow. Migrating it
  and `UserProfileModal.vue` onto the shared component is an optional final phase,
  skippable if diffs get large.
- No new dependencies (no headless-UI/dialog libraries; keep hand-rolled pattern).

## Affected files

| File | Change |
| --- | --- |
| `frontend/src/admin/ModalDialog.vue` | **new** — shared overlay/dialog shell |
| `frontend/src/admin/telegram/NotifyPhase1.vue` | move 4 form blocks into modals; add open/close refs |
| `frontend/src/admin/telegram/telegram.css` | minor: form-in-modal layout helpers if needed |
| `frontend/src/i18n/locales/en.ts` | new keys: modal titles + add-buttons |
| `frontend/src/i18n/locales/zh-CN.ts` | same keys, Chinese |
| `frontend/e2e/notify-center.spec.ts` | open modals before filling forms; new open/close assertions |
| `frontend/e2e/support/mock-api.ts` | only if a new fixture is needed (likely none) |
| `frontend/src/admin/AddAccountModal.vue` | optional phase 5 only |
| `frontend/src/admin/UserProfileModal.vue` | optional phase 5 only |

## Phased implementation steps

### Phase 1 — shared `ModalDialog.vue`

Create `frontend/src/admin/ModalDialog.vue`:

- Props: `open: boolean`, `title: string`, optional `width` (default
  `min(520px, 100%)`).
- Emits: `close`. Slots: default (body), optional `footer`.
- Behavior copied from `AddAccountModal.vue:137-142` and its scoped styles
  (`.modal-overlay`, `.modal`, `.modal-head`, `.modal-body`): overlay
  `@click.self="$emit('close')"`, ✕ button, `role="dialog"` + `aria-modal="true"`
  + `aria-label` from `title`. Add: `Escape` keydown closes (listener attached
  while open, removed on unmount), body slot scrolls (`max-height: min(84vh, …)`,
  `overflow: auto`) so the tall rule form fits small screens.
- Reuse the Reading Room CSS variables exactly as AddAccountModal does; z-index
  100 to match.

**Acceptance criteria**

- Component compiles; `npm run typecheck` passes.
- Mounted with `open=false` renders nothing; `open=true` renders overlay + panel.
- Overlay click, ✕ click, and Escape each emit `close` exactly once; clicks inside
  the panel do not.

### Phase 2 — channels form → modal

In `NotifyPhase1.vue`:

- Add `channelModalOpen = ref(false)`. "添加渠道" becomes a section-level button
  that calls `resetChannelForm()` then opens the modal; row "编辑" calls the
  existing `editChannel(channel)` then opens the modal.
- Move the two existing form rows (currently above the list) into
  `<ModalDialog :title="editingChannelId ? t(...editChannelTitle) : t(...createChannelTitle)">`.
  Footer: existing save button (label already switches create/update) + cancel.
- Modal close (any path) calls `resetChannelForm()`. A successful `saveChannel()`
  also closes the modal (keep the existing `if (ok) resetChannelForm()` and add
  `channelModalOpen.value = false`).
- Keep the masked-token rule: token input still starts empty on edit with the
  `channelTokenKeep` placeholder.
- i18n keys (both locales): `createChannelTitle`, `editChannelTitle` (reuse
  existing `createChannel`/`updateChannel`/`cancelEdit` button labels).

**Acceptance criteria**

- Channels tab shows only the list + "添加渠道" button; no inline inputs.
- Create flow: button → empty modal → save → POST `/api/admin/channels` → modal
  closes → list reloads.
- Edit flow: row 编辑 → prefilled modal (token empty) → save → PATCH
  `/api/admin/channels/:platform/:id`; blank token omitted from payload.
- Updated e2e: existing two channel-edit tests amended to open the modal and still
  assert the PATCH payloads (no `botToken` key when blank; replacement token when
  typed); a new assertion that closing via ✕ discards edit state (next open of
  "添加渠道" shows an empty form and the create button label).
- `npm run typecheck` and `npx playwright test e2e/notify-center.spec.ts` pass.

### Phase 3 — rules form + import → modals

- `ruleModalOpen = ref(false)`: "新建规则" section button opens it after
  `resetRuleForm()`; row 编辑 calls existing `editRule(rule)` then opens it. The
  whole rule form block (selects, textareas, filter row, push-strategy row) moves
  into the modal body; save/cancel go to the footer. Successful `saveRule()`
  closes the modal.
- `importModalOpen = ref(false)`: "导入规则" button opens a modal containing the
  import textarea, preview/apply buttons, and the preview list. Apply success
  closes it; preview keeps it open.
- Batch enable/disable/delete buttons and the checkbox list stay inline (they act
  on the list, not on a form).
- i18n keys (both locales): `createRuleTitle`, `editRuleTitle`, `importRules`
  (button + title).

**Acceptance criteria**

- Rules tab shows list + two buttons (create, import); no inline form fields.
- Create/edit/import each round-trip against the existing endpoints unchanged
  (verify via e2e request assertions, mirroring the existing rule-delete test).
- Existing "rule deletion" e2e still passes untouched; add one e2e that edits the
  mock rule via the modal and asserts PATCH `/api/admin/rules/31`.
- Typecheck + notify-center spec pass.

### Phase 4 — whitelist grant + auth-code → modals

- `grantModalOpen` / `authCodeModalOpen` refs; two buttons in the whitelist
  section ("添加白名单", "生成授权码") open small modals wrapping the existing
  input rows and existing `addGrant()` / `createAuthCode()` handlers.
- The generated code display (`authCode` ref) stays visible inside the auth-code
  modal after success (do **not** auto-close — the admin must copy the code);
  grant modal closes on success as elsewhere.
- i18n keys (both locales): `addGrantTitle`, `generateCodeTitle`.

**Acceptance criteria**

- Whitelist tab shows the grants list, auth-code list, and the two buttons.
- Grant add POSTs `/api/admin/whitelist` and closes; auth-code POST shows the code
  inside the open modal.
- One new e2e covering the grant modal round-trip; typecheck + spec pass.

### Phase 5 (optional, skip if diffs balloon) — converge existing modals

- Rebase `UserProfileModal.vue` (simple content case) and, only if trivial,
  `AddAccountModal.vue` onto `ModalDialog.vue`, deleting their duplicated
  overlay/backdrop CSS.

**Acceptance criteria**

- No visual regression (same width, title placement, close affordances);
  full e2e suite (`npx playwright test`) passes; typecheck passes.

## Risks

- **e2e coupling**: notify-center tests select by placeholder/button text; moving
  fields into modals changes visibility timing. Mitigation: update tests in the
  same phase as each conversion; run the spec per phase, not once at the end.
- **Edit-state leakage**: modal closed via overlay/Escape must not leave
  `editingChannelId`/`editingRuleId` set, or the next "add" would silently PATCH.
  Mitigation: single close handler per modal that always calls the corresponding
  reset function; acceptance tests assert create-mode after cancel.
- **Feedback placement**: the shared `feedback` ref renders at the top of the
  panel, which a modal overlay hides. Mitigation: also render the feedback line
  inside the open modal footer (read-only reuse of the same ref — no logic
  change).
- **Auth-code copy flow**: auto-closing on success would destroy the one-time code
  display. Mitigation is designed in (Phase 4 keeps modal open).
- **Platform switch while a modal is open** (channel modal + platform `watch`
  resets the form): keep the existing reset and also close any open modal in the
  `selectedPlatform` watcher.
- **Scope creep** into AddAccountModal's onboarding flow — explicitly optional and
  last.

## Execution prompt for GPT/Codex

```
You are implementing a planned refactor in the repo at /opt/code/weibogroup.

Read task.md at the repository root in full before touching any code. task.md is
the single source of truth: implement exactly the phases, file list, and
acceptance criteria it specifies, in order (Phase 1 → 4; Phase 5 is optional and
must be skipped if it requires touching AddAccountModal's onboarding logic).
Do NOT redesign the solution: do not introduce a dialog/headless-UI library, do
not restructure NotifyPhase1.vue's script functions or API payloads, do not
change any backend file, and do not convert forms task.md lists as non-goals
(BackfillForm, targets input, keyword alerts, export panel).

Hard constraints:
- Reuse the existing handlers (saveChannel, saveRule, addGrant, createAuthCode,
  previewImport, applyImport) unchanged; modals only wrap their markup and add
  open/close state.
- Preserve the masked-token semantics: the channel edit modal's token input
  starts empty; a blank token must be omitted from the PATCH payload.
- Every close path of a create/edit modal must reset the corresponding editing
  state (editingChannelId / editingRuleId).
- The auth-code modal must stay open after generation so the code can be copied.
- Add every new user-visible string to BOTH i18n locales
  (frontend/src/i18n/locales/en.ts and zh-CN.ts) under admin.ui.telegram.phase1.
- After each phase, run: npm run typecheck && npx playwright test
  e2e/notify-center.spec.ts — both must pass before starting the next phase.
  Update the e2e spec alongside each phase as task.md describes.
- As you complete each phase, check off its boxes in task.md. If an acceptance
  criterion cannot be met without deviating from the plan, STOP and report the
  conflict instead of improvising.
```

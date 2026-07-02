# Task: edit push notification rules from Telegram (hybrid UX)

## Goal
Let allowlisted admins edit an **existing** push rule's fields from Telegram chat.
No create/delete from chat (scope: field edits only).

Two interaction paths, sharing ONE core (`cmdSetRoute`):
1. **Buttons** — `/routes` renders each route as an inline-keyboard button; tapping opens
   a route card with a mute/unmute toggle and per-field ✏️ edit buttons; tapping an edit
   button sends a ForceReply prompt, and the user's reply is the new value.
2. **Text fast path** — `/setroute <id> <field> <value>` for power users / scripting.

## Background — what a "push rule" is here
A push rule is a row in the `telegram_routes` table (`src/db/schema.ts:335`). Fields:

| Column | Meaning |
|---|---|
| `label` | Human name shown in `/routes` |
| `targetChats` | Where the alert is sent (chat ids, delimited) |
| `keywords` | Per-route keyword list (comma/newline separated) |
| `messageTemplate` | Formatting of the pushed message |
| `enabled` | On/off (already toggled via `/mute` `/unmute`) |
| `filterAccounts` / `filterGroups` | Only fire for these Weibo accounts/groups |
| `filterSenderUids` / `filterSenderNames` | Only fire for these senders |
| `commandManaged` | Marks a route as touched/owned by bot commands |

At delivery, `buildRouteMatch()` (`src/services/telegram-routing.ts:70`) walks these
filters in order and drops the message if any filter excludes it. Delimited lists are
parsed by `parseDelimitedList` (splits on `,` / newline).

The repo already has the write primitives — `createTelegramRoute`,
`updateTelegramRoute`, `deleteTelegramRoute` (`src/db/repo/telegram.ts`). This is a
command-surface + parsing job, **not** a schema change.

## Interaction design (button path)

Flow (all UI text in Chinese, house style):

```
/routes            → 📮 推送规则： + one inline button per route: [#3 报警组 ✅] …
tap a route        → route card: label/enabled + current field values, with buttons:
                     [🔇 静音|🔔 恢复] [✏️ keywords] [✏️ targets] [✏️ label]
                     [✏️ template] [✏️ accounts] [✏️ groups] [✏️ senders] [✏️ sendernames]
tap ✏️ <field>     → bot replies with ForceReply prompt:
                     「回复此消息以设置 #<id> <field>
                       （当前：<value or 空>；发送 - 清空）」
user replies       → value applied via cmdSetRoute; confirm with old → new values
```

**Statelessness is a hard requirement** — no session middleware, no Telegraf Scenes:
- Callback data encodes everything: `sr:<routeId>:<field>` for edit buttons,
  `sr:<routeId>:mute` / `sr:<routeId>:unmute` for the toggle, `sr:<routeId>` to open
  the card. Callback data max is 64 bytes; these fit comfortably.
- The value reply is matched by `reply_to_message`: register a text handler that fires
  only when the message replies to a bot message whose first line matches the prompt
  pattern (`回复此消息以设置 #(\d+) (\w+)`). Parse route id + field from that line —
  the prompt text IS the state.
- **Callback queries must pass the same `isAdminSender` allowlist check as write
  commands** (buttons are visible to anyone in the chat; `ctx.from` is present on
  callback queries). Answer denied taps with `answerCbQuery('⛔ 无权限')`.
- After a successful callback action, `answerCbQuery()` and update the card in place
  (`editMessageText`) rather than posting a new message.

## Text fast path
`/setroute <id> <field> <value>`
- `<id>` — route id (from `/routes`)
- `<field>` — friendly name mapped to a DB column:
  - `label` → `label`
  - `targets` → `targetChats`
  - `keywords` → `keywords`
  - `template` → `messageTemplate`
  - `accounts` → `filterAccounts`
  - `groups` → `filterGroups`
  - `senders` → `filterSenderUids`
  - `sendernames` → `filterSenderNames`
- `<value>` — free text, everything after the field token (may contain spaces/commas).
  A **missing** value is a usage error; to clear a field, pass the literal sentinel `-`.
  (Rationale: `/setroute 3 targets` with a forgotten value must not silently kill delivery.)

## Where to implement (follow existing patterns exactly)

### 1. `src/services/telegram/commands.ts`
- Add a pure `cmdSetRoute(db, botId, arg)` next to `cmdSetRouteMuted` (`commands.ts:85`).
  - Parse `arg` into `{ id, field, value }`.
  - Verify the route belongs to `botId` (same ownership check `cmdSetRouteMuted` does —
    a route from another bot returns "未找到"). CAVEAT: `listTelegramRoutesForBot`
    (`src/db/repo/telegram.ts:36`) only selects `id, label, enabled, keywords, targetChats`
    — it does NOT return `messageTemplate` or the filter columns. To echo the previous
    value for all fields, extend that select to include the remaining editable columns
    (preferred; it's only used by bot commands) or fetch via `listTelegramRoutes()` and
    match on `botId`.
  - Call `db.telegram.updateTelegramRoute({ id, [column]: value, commandManaged: 1 })`.
  - Return Chinese status strings in house style (`✅ …` / `⚠️ …` / `用法：…`) and echo
    the **new** value back. Also echo the **previous** value so a mistaken clear is visible.
- Register it in `registerAdminCommands` behind the `admin()` guard
  (`commands.ts:163-168`) — it's a write command, so it MUST be allowlist-gated, never
  open like `/status`.
- Add entries to `HELP` (`commands.ts:95`) and `COMMAND_DEFS` (`commands.ts:107`).

Button-path additions — keep the core **pure** (no Telegraf types), wiring thin:
- `cmdRoutesKeyboard(db, botId)` → `{ text, buttons: Array<Array<{ text, data }>> }`
  (plain data; the wiring layer converts to Telegraf `Markup.inlineKeyboard`).
- `cmdRouteCard(db, botId, routeId)` → same shape: card text (current field values,
  truncate long values to ~64 chars for display) + toggle/edit buttons.
- `buildEditPrompt(routeId, field, currentValue)` → the ForceReply prompt string;
  `parseEditPrompt(text)` → `{ routeId, field } | undefined`. Keeping build/parse as a
  pure pair makes the "prompt text is the state" contract unit-testable.
- Wiring in `registerAdminCommands`: `bot.action(/^sr:/, …)` for callbacks and a
  `bot.on('text')` handler for prompt replies, both funneling through the existing
  `admin()`-style guard, both delegating to `cmdSetRoute` / `cmdSetRouteMuted`.
- Change `/routes` to send the inline keyboard version (text list stays as fallback
  content in the same message).

### 2. `src/services/telegram/commands.test.ts`
- Add a round-trip test mirroring the `routes mute / unmute` test (`commands.test.ts:70`):
  - create a route, set each field, assert the DB row changed and the reply text matches;
  - assert wrong bot / unknown field / missing value return the usage / not-found messages;
  - assert `-` clears a field (DB column becomes `''`) and the reply shows the previous value.
- Button-path tests (pure layer only; no Telegraf needed):
  - `cmdRoutesKeyboard` / `cmdRouteCard` return expected texts and callback data
    (`sr:<id>:<field>`), including the mute/unmute toggle reflecting `enabled`;
  - `buildEditPrompt` → `parseEditPrompt` round-trips `{ routeId, field }`, and
    `parseEditPrompt` returns `undefined` for arbitrary non-prompt text;
  - editing via the parsed prompt + `cmdSetRoute` updates the DB row (same assertions
    as the text-path test).

## Design decisions (recommendations)
- **Unknown field name** → return a `用法：` message listing valid fields. Don't silently no-op.
- **Delimited list fields** — store the raw string as typed; don't validate that ids exist.
- **Destructive edits** — clearing `targets` kills a rule's delivery. Require the `-`
  sentinel to clear, and echo the previous value in the reply so a mistake is visible.

## Guardrails
- Do NOT touch the schema or add migrations — columns and repo methods already exist.
- Keep command functions pure (db in, plain data out); no Telegraf types inside `cmd*`.
- NO session middleware and NO Telegraf Scenes/Wizards — the ForceReply prompt text and
  callback data carry all state.
- Callback handlers are write paths: gate them with the same allowlist as `/setroute`.
- Verify with the repo test command (`node:test` + `createTestDatabase()`).

## Verification
- Run the command test file; confirm new cases pass.
- Trace one `updateTelegramRoute` call to confirm `commandManaged` is set to 1.

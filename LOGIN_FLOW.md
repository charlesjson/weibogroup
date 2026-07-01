# Weibo Login Flow — Recon Notes

Captured by `scripts/analyze-login.ts` (headless Chromium against live weibo.com, 2026-07).
These are the selectors and signals the collector onboarding flow drives.

## Entry point

- `https://weibo.com/` redirects to `…/newlogin?…&openLoginLayer=0` and only shows a
  **登录/注册** button — the login panel is NOT auto-opened. Do **not** scrape login here.
- **Use `https://passport.weibo.com/sso/signin` directly** — title `登录 - 微博`, login UI present.

## Login methods on the passport page

The page is built with atomic/utility CSS classes (`w-full`, `py-3`, `bg-brand`) that are
**not stable selectors**. Anchor on semantic attributes instead:

### 1. QR scan (PRIMARY — reliable, no anti-bot)
- QR is a plain image: `img[src*="qr.weibo"]` (src like
  `https://v2.qr.weibo.cn/inf/gen?api_key=…&data=https%3A%2F%2Fpassport.weibo.cn%2Fsignin%2F`).
- Capture for the UI via **element screenshot → base64 PNG** (works headless; it's just an `<img>`).
- The QR encodes a static signin URL; scanning it in the Weibo mobile app authorizes the session.
- No canvas involved.

### 2. Phone + SMS code (SECONDARY — needs code relay)
- Phone input: `input[placeholder="手机号"]`
- SMS code input: `input[placeholder="验证码"]`
- Country code dropdown: `#dropdownDefaultButton` (defaults to `+86`)
- Submit: a `button` whose text is `登录/注册`
- A "获取验证码" (send code) control appears near the code input after a valid phone is entered —
  discover it at runtime (text match) rather than hard-coding.
- There is also a WeChat login option (`wechat.png`) — out of scope.

> NOTE: username/**password** is not the default surface — the passport page defaults to
> phone+SMS. The onboarding "second method" is therefore **SMS code relay**, matching the
> `code_input` session column. (A password tab may exist behind another toggle but is not
> the reliable path.)

## Authoritative login signal

- **Guests already receive `SUB`/`SUBP` cookies** on first visit, so cookie presence is NOT a
  login signal (false positive).
- Verify login the way `scripts/weibo-login.ts` / `src/services/collector/session.ts` already do:
  navigate to `https://api.weibo.com/chat#/chat`, then call
  `https://api.weibo.com/webim/query_primary_info.json?source=…` and require
  `data.profile.id` — that id is the account UID used everywhere else.

## Implications for onboarding

1. Launch a persistent context in a fresh profile dir, go to `passport.weibo.com/sso/signin`.
2. Grab the QR `<img>` → base64 → surface to the Add Account modal.
3. Poll for the authoritative chat-API signal; on success capture the UID, move the profile dir
   to `/app/profiles/<uid>`, upsert the account, and hand off to the account supervisor.
4. For SMS mode: fill phone, trigger send-code, surface `awaiting_2fa`, consume the relayed
   `code_input`, submit, then the same success path.

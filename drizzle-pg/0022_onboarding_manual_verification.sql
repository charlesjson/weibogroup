-- Human-in-the-loop relay for Weibo CAPTCHA-like onboarding challenges.

ALTER TABLE "account_onboarding_sessions"
ADD COLUMN IF NOT EXISTS "verification_image" text,
ADD COLUMN IF NOT EXISTS "verification_prompt" text,
ADD COLUMN IF NOT EXISTS "verification_input" text,
ADD COLUMN IF NOT EXISTS "verification_requested_at" integer;

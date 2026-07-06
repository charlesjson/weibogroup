-- Allow the viewer to request another SMS code while the collector is driving
-- an active phone-login onboarding session.

ALTER TABLE "account_onboarding_sessions"
ADD COLUMN IF NOT EXISTS "sms_resend_requested_at" integer;

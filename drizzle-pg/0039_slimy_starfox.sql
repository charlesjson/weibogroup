ALTER TABLE "llm_settings" ADD CONSTRAINT "llm_settings_active_profile_fk" FOREIGN KEY ("active_profile_id") REFERENCES "llm_saved_profiles"("id") ON DELETE set null ON UPDATE no action;

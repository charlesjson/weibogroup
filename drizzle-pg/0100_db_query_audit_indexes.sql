CREATE INDEX IF NOT EXISTS "idx_push_jobs_destination_created" ON "push_jobs" USING btree ("destination_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_jobs_destination_throttle" ON "push_jobs" USING btree ("destination_id", coalesce("sent_at", "created_at") DESC) WHERE "status" IN ('queued', 'sending', 'delivering', 'sent');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_alert_events_claimable" ON "alert_events" USING btree ("id" ASC) WHERE "status" IN ('pending', 'processing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_created_at" ON "activity_logs" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_rule_hits_rule_created" ON "rule_hits" USING btree ("rule_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_history_jobs_session_kind_status" ON "history_jobs" USING btree ("session_id", "job_kind", "status") WHERE "session_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_messages_account_mid" ON "direct_messages" USING btree ("account_id", "message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_threads_account_last_mid" ON "direct_message_threads" USING btree ("account_id", "last_message_id") WHERE "last_message_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_messages_thread_mid_order" ON "direct_messages" USING btree ("account_id", "peer_uid", (CASE WHEN "message_id"<>'' AND translate("message_id",'0123456789','')='' THEN '0:'||lpad(length(coalesce(nullif(ltrim("message_id",'0'),''),'0'))::text,10,'0')||':'||coalesce(nullif(ltrim("message_id",'0'),''),'0') ELSE '1:'||"message_id" END) DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_visible_updated_at" ON "messages" USING btree ("updated_at" DESC, "account_id" DESC, "group_id" DESC, "message_id" DESC) WHERE "is_deleted" = 0 AND length(btrim(coalesce("content", ''))) > 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_message_assets_account_asset_key" ON "message_assets" USING btree ("account_id", "asset_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_message_assets_account_url" ON "message_assets" USING btree ("account_id", "url") WHERE "url" IS NOT NULL AND "url" <> '';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_message_assets_broken_fid" ON "message_assets" USING btree ("account_id", "group_id", "message_id") WHERE "asset_type" = 'fid' AND ("title" IS NULL OR btrim("title") = '' OR "title" IN ('__weibo_audio__', '__weibo_audio_fid__'));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_trash_deleted_at" ON "messages" USING btree ("deleted_at" DESC NULLS LAST, "account_id" DESC, "group_id" DESC, "message_id" DESC) WHERE "is_deleted" = 1;

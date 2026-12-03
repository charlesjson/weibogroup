-- All identifiers, credentials and payloads are synthetic. This seed also
-- works on the deployed pre-0083 schema. IDs are deliberately not contiguous.
INSERT INTO app_users(id,username,password_hash,role,status,created_at,updated_at)
SELECT 'other-owner','fixture-member',password_hash,'user','active',1,1 FROM app_users WHERE id='legacy-owner';
INSERT INTO api_tokens(owner_user_id,name,token_hash,prefix,scopes,expires_at,request_count,created_at)
VALUES ('legacy-owner','fixture reader',encode(sha256(convert_to('wg_ai_'||repeat('a',43),'UTF8')),'hex'),'wg_ai_aaaaaaaa','["api:read"]',2100000000,3,1);
INSERT INTO accounts(account_id,owner_user_id,uid,profile_dir,config_id,cookies_json,updated_at)
VALUES ('alias','legacy-owner','91001','/fixture/alias','stable-config','[{"name":"fixture","value":"scrubbed"}]',1);
INSERT INTO accounts(account_id,owner_user_id,uid,profile_dir,updated_at)
VALUES ('foreign','other-owner','91002','/fixture/foreign',1);
INSERT INTO groups(account_id,group_id,name,updated_at) VALUES ('alias','7','Archive',1);
INSERT INTO messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at)
VALUES ('alias','7','9007199254740992',1700000000,'scrubbed A','{}',1,1),
       ('alias','7','9007199254740993',1700000000,'scrubbed B','{}',1,1);
INSERT INTO account_leases(account_id,owner,expires_at,acquired_at,updated_at)
VALUES ('stable-config','fixture-old-collector',2000000200,1700000000,1700000100);
INSERT INTO history_jobs(id,account_id,group_id,job_kind,status,cursor_mid,target_mid,lease_owner,lease_expires_at,claim_generation,next_run_at,pages_done,created_at,updated_at)
VALUES (71,'alias','7','catchup','running','9007199254740993','9007199254740992','fixture-old-collector',2000000100,4,2000000000,3,1,2);
INSERT INTO crawl_commands(account_id,group_id,kind,expires_at,created_at,updated_at)
VALUES ('alias','7','sync-latest',2000000300,1,2);
INSERT INTO notification_channels(platform,channel_config_id,owner_user_id,enabled,created_at,updated_at)
VALUES ('telegram',41,'legacy-owner',0,1,1);
INSERT INTO push_targets(id,owner_user_id,platform,channel_config_id,chat_id,created_at,updated_at)
VALUES (42,'legacy-owner','telegram',41,'fixture-destination',1,1);
INSERT INTO monitor_rules(id,owner_user_id,platform,created_at,updated_at)
VALUES (43,'legacy-owner','telegram',1,1);
INSERT INTO monitor_rule_destinations(id,owner_user_id,platform,rule_id,target_id,created_at,updated_at)
VALUES (44,'legacy-owner','telegram',43,42,1,1);
INSERT INTO alert_events(id,account_id,group_id,message_id,payload_json,status,created_at)
VALUES (51,'alias','7','9007199254740992','{}','done',1),(52,'alias','7','9007199254740993','{}','done',1);
INSERT INTO push_jobs(id,owner_user_id,alert_event_id,platform,channel_config_id,rule_id,destination_id,target_chat,alert_json,status,attempts,claimed_at,sent_at,created_at,updated_at)
VALUES (61,'legacy-owner',51,'telegram',41,43,44,'fixture-destination','{}','sent',1,1700000000,1700000001,1,2),
       (62,'legacy-owner',52,'telegram',41,43,44,'fixture-destination','{}','cancelled',1,1700000000,NULL,1,2);

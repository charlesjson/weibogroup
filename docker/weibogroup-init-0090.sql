-- WeiboGroup fresh database bootstrap schema & migration ledger through 0090_viewer_send_receipts.
-- Auto-applied via /docker-entrypoint-initdb.d/01-weibogroup-init.sql or imported with psql ON_ERROR_STOP=1.
\set ON_ERROR_STOP on
BEGIN;
--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: register_viewer_account_instance(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.register_viewer_account_instance() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO '$user', 'public'
    AS $$
BEGIN
  INSERT INTO viewer_account_instances(account_id, initial_xmin)
  VALUES (NEW.account_id, NEW.xmin::text);
  RETURN NULL;
END
$$;


--
-- Name: repair_empty_recall_original(integer, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.repair_empty_recall_original(event_id integer, observed_source text DEFAULT NULL::text) RETURNS void
    LANGUAGE sql
    AS $$
WITH original AS MATERIALIZED (
 SELECT a.id,a.account_id,a.group_id,a.message_id,a.status,a.error,a.source,a.payload_json,a.claimed_at,a.processed_at,
   m.recall_placeholder,m.is_deleted,m.alert_eligible,m.content,m.sender_uid,m.sender_name,m.message_time,g.name AS group_name
 FROM alert_events a JOIN messages m USING(account_id,group_id,message_id) JOIN groups g USING(account_id,group_id)
 WHERE a.id=event_id AND (a.status IN ('awaiting-original','pending','processing') OR
   (a.status='dead' AND a.error='invalid alert payload'))
   AND (m.recall_placeholder=1 OR (m.is_recalled=1 AND nullif(btrim(m.content),'') IS NOT NULL
     AND nullif(m.sender_uid,'') IS NOT NULL AND m.message_time IS NOT NULL))
   AND CASE WHEN pg_input_is_valid(a.payload_json,'jsonb') THEN
     jsonb_typeof(a.payload_json::jsonb->'content')='string' AND btrim(a.payload_json::jsonb->>'content')=''
     ELSE false END
 FOR UPDATE OF m,a
), audit AS (
 INSERT INTO recall_event_repairs(alert_event_id,prior_state)
 SELECT r.id,jsonb_build_object('status',r.status,'error',r.error,'source',r.source,'payload',r.payload_json,
   'claimedAt',r.claimed_at,'processedAt',r.processed_at) FROM original r ON CONFLICT DO NOTHING
), provenance AS (
 UPDATE messages m SET source=coalesce(observed_source,'unknown') FROM original r WHERE r.recall_placeholder=0
   AND (m.account_id,m.group_id,m.message_id)=(r.account_id,r.group_id,r.message_id)
)
UPDATE alert_events a SET
 status=CASE WHEN r.is_deleted<>0 THEN 'suppressed-deleted'
   WHEN r.recall_placeholder=1 OR r.alert_eligible=0 THEN 'awaiting-original' ELSE 'pending' END,
 payload_json=CASE WHEN r.is_deleted=0 AND r.recall_placeholder=0 AND r.alert_eligible=1 THEN
   json_build_object('content',r.content,'senderUid',r.sender_uid,'senderName',coalesce(r.sender_name,r.sender_uid),
     'messageTime',r.message_time,'groupName',r.group_name)::text ELSE a.payload_json END,
 source=CASE WHEN r.recall_placeholder=0 THEN coalesce(observed_source,'unknown') ELSE a.source END,
 error=NULL,claimed_at=NULL,processed_at=NULL
FROM original r WHERE a.id=r.id;
$$;


--
-- Name: update_group_message_counts(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_group_message_counts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE old_visible boolean := false; new_visible boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_visible := OLD.is_deleted = 0; END IF;
  IF TG_OP <> 'DELETE' THEN new_visible := NEW.is_deleted = 0; END IF;
  IF TG_OP = 'UPDATE' AND old_visible = new_visible
    AND OLD.account_id = NEW.account_id AND OLD.group_id = NEW.group_id THEN RETURN NEW; END IF;
  -- A group/account key rename cascades the summary row itself. The message
  -- trigger must not add the same visible messages again under the new key.
  IF TG_OP = 'UPDATE' AND old_visible = new_visible
    AND (OLD.account_id <> NEW.account_id OR OLD.group_id <> NEW.group_id)
    AND NOT EXISTS (SELECT 1 FROM groups WHERE account_id = OLD.account_id AND group_id = OLD.group_id)
  THEN RETURN NEW; END IF;
  IF old_visible THEN
    UPDATE group_message_counts SET message_count = message_count - 1
    WHERE account_id = OLD.account_id AND group_id = OLD.group_id;
  END IF;
  IF new_visible THEN
    INSERT INTO group_message_counts (account_id, group_id, message_count)
    VALUES (NEW.account_id, NEW.group_id, 1)
    ON CONFLICT (account_id, group_id) DO UPDATE
    SET message_count = group_message_counts.message_count + 1;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;


--
-- Name: update_user_message_stats(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_user_message_stats() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_active boolean := false;
  new_active boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_active := NULLIF(OLD."sender_uid", '') IS NOT NULL
      AND OLD."is_deleted" = 0
      AND OLD."is_system" = 0;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_active := NULLIF(NEW."sender_uid", '') IS NOT NULL
      AND NEW."is_deleted" = 0
      AND NEW."is_system" = 0;
  END IF;

  -- A re-crawl normally updates only content/profile metadata. If the active
  -- sender key is unchanged, keep its count and repair the timestamp only
  -- when the message time itself changed.
  IF TG_OP = 'UPDATE'
    AND old_active
    AND new_active
    AND OLD."account_id" = NEW."account_id"
    AND OLD."group_id" = NEW."group_id"
    AND OLD."sender_uid" = NEW."sender_uid"
  THEN
    IF OLD."message_time" IS DISTINCT FROM NEW."message_time" THEN
      UPDATE "user_message_stats"
      SET "last_message_time" = (
        SELECT max("message_time")
        FROM "messages"
        WHERE "account_id" = NEW."account_id"
          AND "group_id" = NEW."group_id"
          AND "sender_uid" = NEW."sender_uid"
          AND "is_deleted" = 0
          AND "is_system" = 0
      ),
      "updated_at" = EXTRACT(EPOCH FROM now())::integer
      WHERE "account_id" = NEW."account_id"
        AND "group_id" = NEW."group_id"
        AND "sender_uid" = NEW."sender_uid";
    END IF;
    RETURN NEW;
  END IF;

  IF old_active THEN
    UPDATE "user_message_stats"
    SET "message_count" = GREATEST("message_count" - 1, 0),
        "last_message_time" = CASE
          WHEN "message_count" <= 1 THEN NULL
          WHEN "last_message_time" IS NOT DISTINCT FROM OLD."message_time" THEN (
            SELECT max("message_time")
            FROM "messages"
            WHERE "account_id" = OLD."account_id"
              AND "group_id" = OLD."group_id"
              AND "sender_uid" = OLD."sender_uid"
              AND "is_deleted" = 0
              AND "is_system" = 0
          )
          ELSE "last_message_time"
        END,
        "updated_at" = EXTRACT(EPOCH FROM now())::integer
    WHERE "account_id" = OLD."account_id"
      AND "group_id" = OLD."group_id"
      AND "sender_uid" = OLD."sender_uid";

    DELETE FROM "user_message_stats"
    WHERE "account_id" = OLD."account_id"
      AND "group_id" = OLD."group_id"
      AND "sender_uid" = OLD."sender_uid"
      AND "message_count" <= 0;
  END IF;

  IF new_active THEN
    INSERT INTO "user_message_stats" (
      "account_id", "group_id", "sender_uid", "message_count", "last_message_time", "updated_at"
    ) VALUES (
      NEW."account_id", NEW."group_id", NEW."sender_uid", 1, NEW."message_time",
      EXTRACT(EPOCH FROM now())::integer
    )
    ON CONFLICT ("account_id", "group_id", "sender_uid") DO UPDATE
    SET "message_count" = "user_message_stats"."message_count" + 1,
        "last_message_time" = CASE
          WHEN EXCLUDED."last_message_time" IS NULL THEN "user_message_stats"."last_message_time"
          WHEN "user_message_stats"."last_message_time" IS NULL THEN EXCLUDED."last_message_time"
          ELSE GREATEST("user_message_stats"."last_message_time", EXCLUDED."last_message_time")
        END,
        "updated_at" = EXTRACT(EPOCH FROM now())::integer;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;


--
-- Name: weibogroup_text_bigrams(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.weibogroup_text_bigrams(value text) RETURNS text[]
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  SELECT coalesce(array_agg(DISTINCT character || next_character)
    FILTER (WHERE next_character IS NOT NULL), ARRAY[]::text[])
  FROM (
    SELECT character, lead(character) OVER (ORDER BY position) AS next_character
    FROM unnest(string_to_array(value, NULL)) WITH ORDINALITY AS chars(character, position)
  ) AS pairs
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: __drizzle_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.__drizzle_migrations (
    id integer NOT NULL,
    hash text NOT NULL,
    created_at bigint
);


--
-- Name: __drizzle_migrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.__drizzle_migrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: __drizzle_migrations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.__drizzle_migrations_id_seq OWNED BY public.__drizzle_migrations.id;


--
-- Name: account_leases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account_leases (
    account_id text NOT NULL,
    owner text NOT NULL,
    expires_at integer NOT NULL,
    acquired_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: account_onboarding_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account_onboarding_sessions (
    id integer NOT NULL,
    label text DEFAULT ''::text NOT NULL,
    mode text DEFAULT 'qr'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    phone text,
    code_input text,
    code_requested_at integer,
    qr_image text,
    qr_expires_at integer,
    account_id text,
    profile_dir text,
    error text,
    claimed_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    sms_resend_requested_at integer,
    verification_image text,
    verification_prompt text,
    verification_input text,
    verification_requested_at integer,
    owner_user_id text NOT NULL,
    target_account_id text,
    target_uid text
);


--
-- Name: account_onboarding_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.account_onboarding_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: account_onboarding_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.account_onboarding_sessions_id_seq OWNED BY public.account_onboarding_sessions.id;


--
-- Name: accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts (
    account_id text NOT NULL,
    label text,
    profile_dir text NOT NULL,
    uid text,
    screen_name text,
    avatar_url text,
    enabled integer DEFAULT 1 NOT NULL,
    raw_json jsonb,
    cookies_json text,
    config_id text,
    updated_at integer NOT NULL,
    session_status text DEFAULT 'unknown'::text NOT NULL,
    session_checked_at integer,
    archived_at integer,
    owner_user_id text NOT NULL,
    display_order integer,
    session_generation integer DEFAULT 0 NOT NULL
);


--
-- Name: activity_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.activity_logs (
    id integer NOT NULL,
    kind text NOT NULL,
    platform text DEFAULT ''::text NOT NULL,
    channel_config_id integer DEFAULT 0 NOT NULL,
    chat_id text DEFAULT ''::text NOT NULL,
    user_id text DEFAULT ''::text NOT NULL,
    action text NOT NULL,
    detail_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at integer NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: activity_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.activity_logs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: activity_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.activity_logs_id_seq OWNED BY public.activity_logs.id;


--
-- Name: ai_analysis_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_analysis_jobs (
    id text NOT NULL,
    owner_user_id text NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    from_date text NOT NULL,
    to_date text NOT NULL,
    kind text NOT NULL,
    question text,
    status text DEFAULT 'queued'::text NOT NULL,
    message_count integer NOT NULL,
    sampled_message_count integer NOT NULL,
    processed_chunks integer DEFAULT 0 NOT NULL,
    total_chunks integer DEFAULT 0 NOT NULL,
    used_message_count integer DEFAULT 0 NOT NULL,
    truncated integer DEFAULT 0 NOT NULL,
    model text,
    content text,
    error text,
    created_at integer NOT NULL,
    started_at integer,
    finished_at integer,
    updated_at integer NOT NULL,
    error_code text,
    summary_prompt text,
    time_zone text,
    allow_send integer DEFAULT 1 NOT NULL,
    claim_token text,
    run_attempts integer DEFAULT 0 NOT NULL,
    prompt_template_id text NOT NULL,
    prompt_template_version integer NOT NULL,
    prompt_profile_id text,
    prompt_profile_version integer,
    prompt_profile_name text,
    write_started_at integer,
    schedule_run_id text,
    unread_snapshot jsonb,
    CONSTRAINT ai_analysis_jobs_allow_send_check CHECK ((allow_send = ANY (ARRAY[0, 1]))),
    CONSTRAINT ai_analysis_jobs_kind_check CHECK ((kind = ANY (ARRAY['summary'::text, 'ask'::text]))),
    CONSTRAINT ai_analysis_jobs_prompt_profile_version_check CHECK (((prompt_profile_version IS NULL) OR (prompt_profile_version >= 1))),
    CONSTRAINT ai_analysis_jobs_prompt_template_version_check CHECK (((prompt_template_version IS NULL) OR (prompt_template_version >= 1))),
    CONSTRAINT ai_analysis_jobs_run_attempts_check CHECK ((run_attempts >= 0)),
    CONSTRAINT ai_analysis_jobs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT ai_analysis_jobs_truncated_check CHECK ((truncated = ANY (ARRAY[0, 1])))
);


--
-- Name: ai_job_publications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_job_publications (
    id integer NOT NULL,
    job_id text NOT NULL,
    owner_user_id text NOT NULL,
    platform text NOT NULL,
    channel_config_id integer NOT NULL,
    target_chat text NOT NULL,
    reply_to_message_id text,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_chunk_index integer DEFAULT 0 NOT NULL,
    claim_token text,
    claimed_at integer,
    next_retry_at integer,
    last_error text,
    sent_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    CONSTRAINT ai_job_publications_next_chunk_check CHECK ((next_chunk_index >= 0)),
    CONSTRAINT ai_job_publications_platform_check CHECK ((platform = 'telegram'::text)),
    CONSTRAINT ai_job_publications_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'sending'::text, 'delivering'::text, 'sent'::text, 'failed'::text, 'dead'::text])))
);


--
-- Name: ai_job_publications_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ai_job_publications_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ai_job_publications_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ai_job_publications_id_seq OWNED BY public.ai_job_publications.id;


--
-- Name: ai_prompt_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_prompt_profiles (
    id text NOT NULL,
    owner_user_id text NOT NULL,
    name text NOT NULL,
    prompt_overlay text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    is_default integer DEFAULT 0 NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    CONSTRAINT ai_prompt_profiles_default_check CHECK ((is_default = ANY (ARRAY[0, 1]))),
    CONSTRAINT ai_prompt_profiles_name_check CHECK (((length(TRIM(BOTH FROM name)) >= 1) AND (length(TRIM(BOTH FROM name)) <= 80))),
    CONSTRAINT ai_prompt_profiles_overlay_check CHECK ((length(prompt_overlay) <= 2000)),
    CONSTRAINT ai_prompt_profiles_version_check CHECK ((version >= 1))
);


--
-- Name: ai_summary_schedule_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_summary_schedule_runs (
    id text NOT NULL,
    schedule_id text NOT NULL,
    run_date text NOT NULL,
    summary_date text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    job_id text,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at integer DEFAULT 0 NOT NULL,
    error text,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    CONSTRAINT ai_summary_schedule_runs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'submitted'::text, 'skipped'::text, 'cancelled'::text])))
);


--
-- Name: ai_summary_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_summary_schedules (
    id text NOT NULL,
    owner_user_id text NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    time_zone text NOT NULL,
    scheduled_time text DEFAULT '00:10'::text NOT NULL,
    prompt text,
    next_run_date text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    prompt_profile_id text,
    CONSTRAINT ai_summary_schedules_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT ai_summary_schedules_time_check CHECK ((scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text))
);


--
-- Name: alert_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alert_events (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    source text DEFAULT ''::text NOT NULL,
    payload_json text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    error text,
    claimed_at integer,
    processed_at integer,
    created_at integer NOT NULL
);


--
-- Name: alert_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.alert_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: alert_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.alert_events_id_seq OWNED BY public.alert_events.id;


--
-- Name: api_token_audit_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_token_audit_logs (
    id integer NOT NULL,
    token_id integer NOT NULL,
    request_id text NOT NULL,
    method text NOT NULL,
    route text NOT NULL,
    operation_id text,
    account_id text,
    group_id text,
    status_code integer NOT NULL,
    duration_ms integer NOT NULL,
    error_code text,
    created_at integer NOT NULL
);


--
-- Name: api_token_audit_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.api_token_audit_logs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: api_token_audit_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.api_token_audit_logs_id_seq OWNED BY public.api_token_audit_logs.id;


--
-- Name: api_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_tokens (
    id integer NOT NULL,
    name text NOT NULL,
    token_hash text NOT NULL,
    prefix text NOT NULL,
    scopes jsonb NOT NULL,
    expires_at integer,
    last_used_at integer,
    revoked_at integer,
    created_at integer NOT NULL,
    request_count integer DEFAULT 0 NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    total_duration_ms bigint DEFAULT 0 NOT NULL,
    last_status_code integer,
    owner_user_id text NOT NULL,
    CONSTRAINT api_tokens_scopes_array CHECK ((jsonb_typeof(scopes) = 'array'::text))
);


--
-- Name: api_tokens_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.api_tokens_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: api_tokens_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.api_tokens_id_seq OWNED BY public.api_tokens.id;


--
-- Name: app_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_users (
    id text NOT NULL,
    username text NOT NULL,
    password_hash text,
    role text DEFAULT 'user'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    last_login_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    CONSTRAINT app_users_active_password_check CHECK (((status = 'pending'::text) OR (password_hash IS NOT NULL))),
    CONSTRAINT app_users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'user'::text]))),
    CONSTRAINT app_users_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'disabled'::text]))),
    CONSTRAINT app_users_username_format_check CHECK ((username ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'::text))
);


--
-- Name: auth_codes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_codes (
    id integer NOT NULL,
    code text NOT NULL,
    level text DEFAULT 'admin'::text NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    max_uses integer DEFAULT 1 NOT NULL,
    used_count integer DEFAULT 0 NOT NULL,
    expires_at integer NOT NULL,
    created_by text DEFAULT 'admin'::text NOT NULL,
    created_at integer NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: auth_codes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.auth_codes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: auth_codes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.auth_codes_id_seq OWNED BY public.auth_codes.id;


--
-- Name: crawl_commands; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crawl_commands (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    kind text NOT NULL,
    payload_json jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    result_json jsonb,
    error text,
    claimed_by text,
    claimed_at integer,
    expires_at integer NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: crawl_commands_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crawl_commands_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: crawl_commands_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.crawl_commands_id_seq OWNED BY public.crawl_commands.id;


--
-- Name: crawl_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crawl_sessions (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    session_newest text NOT NULL,
    session_oldest text NOT NULL,
    gap_filled_at integer,
    last_poll_at integer,
    last_history_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: crawl_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crawl_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: crawl_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.crawl_sessions_id_seq OWNED BY public.crawl_sessions.id;


--
-- Name: discord_configs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discord_configs (
    id integer NOT NULL,
    label text NOT NULL,
    bot_token text NOT NULL,
    application_id text DEFAULT ''::text NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    proxy_type text DEFAULT ''::text NOT NULL,
    proxy_host text DEFAULT ''::text NOT NULL,
    proxy_port integer DEFAULT 0 NOT NULL,
    proxy_username text DEFAULT ''::text NOT NULL,
    proxy_password text DEFAULT ''::text NOT NULL,
    api_base text DEFAULT ''::text NOT NULL,
    default_target text DEFAULT ''::text NOT NULL,
    remarks text DEFAULT ''::text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: discord_configs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.discord_configs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: discord_configs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.discord_configs_id_seq OWNED BY public.discord_configs.id;


--
-- Name: external_identities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    user_id text NOT NULL,
    created_at integer NOT NULL
);


--
-- Name: group_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.group_members (
    account_id text NOT NULL,
    group_id text NOT NULL,
    uid text NOT NULL,
    first_seen_at integer NOT NULL,
    last_seen_at integer NOT NULL
);


--
-- Name: group_message_counts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.group_message_counts (
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_count integer DEFAULT 0 NOT NULL
);


--
-- Name: group_read_positions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.group_read_positions (
    owner_user_id text NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    message_time integer NOT NULL
);


--
-- Name: groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.groups (
    account_id text NOT NULL,
    group_id text NOT NULL,
    name text NOT NULL,
    tracked integer DEFAULT 1 NOT NULL,
    raw_json jsonb,
    updated_at integer NOT NULL,
    display_order integer,
    quote_revision bigint DEFAULT 0 NOT NULL,
    last_poll_at integer,
    webim_served_at timestamp with time zone,
    webim_served_retry boolean DEFAULT false NOT NULL
);


--
-- Name: history_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.history_jobs (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    job_kind text DEFAULT 'manual'::text NOT NULL,
    request_count integer DEFAULT 20 NOT NULL,
    requested_pages integer DEFAULT 1 NOT NULL,
    fetched_count integer DEFAULT 0 NOT NULL,
    saved_count integer DEFAULT 0 NOT NULL,
    exhausted integer DEFAULT 0 NOT NULL,
    cursor_mid text,
    target_mid text,
    session_id integer,
    error text,
    created_at integer NOT NULL,
    started_at integer,
    finished_at integer,
    updated_at integer NOT NULL,
    interval_seconds integer DEFAULT 6 NOT NULL,
    duration_seconds integer DEFAULT 0 NOT NULL,
    lease_owner text,
    lease_expires_at integer,
    next_run_at integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    pages_done integer DEFAULT 0 NOT NULL,
    completion_reason text,
    payload_json jsonb,
    claim_generation integer DEFAULT 0 NOT NULL,
    retry_of_job_id integer,
    paused_at integer
);


--
-- Name: history_jobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.history_jobs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: history_jobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.history_jobs_id_seq OWNED BY public.history_jobs.id;


--
-- Name: llm_saved_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.llm_saved_profiles (
    id text NOT NULL,
    name text NOT NULL,
    provider text NOT NULL,
    base_url text NOT NULL,
    model text NOT NULL,
    api_key text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    protocol text NOT NULL,
    CONSTRAINT llm_saved_profiles_protocol_check CHECK ((protocol = ANY (ARRAY['chat-completions'::text, 'responses'::text, 'anthropic-messages'::text]))),
    CONSTRAINT llm_saved_profiles_provider_check CHECK ((provider = ANY (ARRAY['openai'::text, 'deepseek'::text, 'volcengine'::text, 'opencodego'::text, 'custom'::text])))
);


--
-- Name: llm_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.llm_settings (
    id integer NOT NULL,
    enabled integer DEFAULT 0 NOT NULL,
    provider text DEFAULT 'openai'::text NOT NULL,
    profiles_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at integer NOT NULL,
    active_profile_id text,
    CONSTRAINT llm_settings_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT llm_settings_provider_check CHECK ((provider = ANY (ARRAY['openai'::text, 'deepseek'::text, 'volcengine'::text, 'opencodego'::text, 'custom'::text]))),
    CONSTRAINT llm_settings_singleton_check CHECK ((id = 1))
);


--
-- Name: market_data_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.market_data_settings (
    id integer NOT NULL,
    enabled integer DEFAULT 0 NOT NULL,
    config_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at integer NOT NULL,
    CONSTRAINT market_data_settings_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT market_data_settings_singleton_check CHECK ((id = 1))
);


--
-- Name: message_assets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.message_assets (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    asset_type text NOT NULL,
    asset_key text NOT NULL,
    url text,
    title text,
    raw_json jsonb,
    updated_at integer NOT NULL
);


--
-- Name: message_assets_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.message_assets_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: message_assets_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.message_assets_id_seq OWNED BY public.message_assets.id;


--
-- Name: message_embeddings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.message_embeddings (
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    model text NOT NULL,
    source_revision bigint NOT NULL,
    embedding public.vector(1536),
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_retry_at integer DEFAULT 0 NOT NULL,
    claimed_at integer,
    claim_owner text,
    last_error text,
    embedded_at integer,
    updated_at integer NOT NULL,
    CONSTRAINT message_embeddings_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'ready'::text, 'failed'::text])))
);


--
-- Name: message_recalls; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.message_recalls (
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL
);


--
-- Name: messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.messages (
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    message_time integer,
    sender_uid text,
    sender_name text,
    content text,
    message_type integer,
    sub_type integer,
    media_type integer,
    recall_status integer,
    is_system integer DEFAULT 0 NOT NULL,
    is_deleted integer DEFAULT 0 NOT NULL,
    message_kind text DEFAULT 'user_message'::text NOT NULL,
    raw_json jsonb NOT NULL,
    inserted_at integer NOT NULL,
    updated_at integer NOT NULL,
    is_recalled integer DEFAULT 0 NOT NULL,
    source text DEFAULT 'unknown'::text NOT NULL,
    alert_eligible integer DEFAULT 0 NOT NULL,
    deleted_at integer,
    embedding_revision bigint DEFAULT 1 NOT NULL,
    quote jsonb,
    recall_placeholder integer DEFAULT 0 NOT NULL
);


--
-- Name: monitor_rule_destinations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.monitor_rule_destinations (
    id integer NOT NULL,
    owner_user_id text NOT NULL,
    platform text NOT NULL,
    rule_id integer NOT NULL,
    target_id integer NOT NULL,
    template text DEFAULT ''::text NOT NULL,
    push_strategy jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: monitor_rule_destinations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.monitor_rule_destinations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: monitor_rule_destinations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.monitor_rule_destinations_id_seq OWNED BY public.monitor_rule_destinations.id;


--
-- Name: monitor_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.monitor_rules (
    id integer NOT NULL,
    platform text NOT NULL,
    name text DEFAULT ''::text NOT NULL,
    keywords jsonb DEFAULT '[]'::jsonb NOT NULL,
    match_type text DEFAULT 'contains'::text NOT NULL,
    source_accounts jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_groups jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_sender_uids jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_sender_names jsonb DEFAULT '[]'::jsonb NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    created_by text DEFAULT 'admin'::text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    ingest_sources jsonb DEFAULT '["realtime", "latest-poll"]'::jsonb NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: monitor_rules_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.monitor_rules_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: monitor_rules_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.monitor_rules_id_seq OWNED BY public.monitor_rules.id;


--
-- Name: notification_channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notification_channels (
    platform text NOT NULL,
    channel_config_id integer NOT NULL,
    owner_user_id text NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    deleted_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    locale text DEFAULT 'zh-CN'::text NOT NULL,
    CONSTRAINT notification_channels_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT notification_channels_locale_check CHECK ((locale = ANY (ARRAY['zh-CN'::text, 'en'::text]))),
    CONSTRAINT notification_channels_platform_check CHECK ((platform = ANY (ARRAY['telegram'::text, 'discord'::text])))
);


--
-- Name: post_reads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_reads (
    id text NOT NULL,
    account_id text NOT NULL,
    owner_user_id text NOT NULL,
    url text NOT NULL,
    status text NOT NULL,
    expires_at integer NOT NULL,
    result jsonb,
    error text
);


--
-- Name: proxy_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.proxy_cache (
    cache_key text NOT NULL,
    content_type text NOT NULL,
    data bytea NOT NULL,
    expires_at integer
);


--
-- Name: push_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_jobs (
    id integer NOT NULL,
    alert_event_id integer,
    platform text NOT NULL,
    channel_config_id integer NOT NULL,
    rule_id integer,
    target_chat text NOT NULL,
    rule_hit_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
    alert_json text NOT NULL,
    template text,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_retry_at integer,
    last_error text,
    claimed_at integer,
    sent_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    owner_user_id text NOT NULL,
    claim_token text,
    destination_id integer,
    recall_repair jsonb
);


--
-- Name: push_jobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.push_jobs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: push_jobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.push_jobs_id_seq OWNED BY public.push_jobs.id;


--
-- Name: push_targets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_targets (
    id integer NOT NULL,
    platform text NOT NULL,
    channel_config_id integer NOT NULL,
    chat_id text NOT NULL,
    chat_type text DEFAULT ''::text NOT NULL,
    display_name text DEFAULT ''::text NOT NULL,
    username text DEFAULT ''::text NOT NULL,
    source text DEFAULT 'manual'::text NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: push_targets_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.push_targets_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: push_targets_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.push_targets_id_seq OWNED BY public.push_targets.id;


--
-- Name: quote_repair_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.quote_repair_jobs (
    id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    revision integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_run_at integer NOT NULL
);


--
-- Name: quote_repair_jobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.quote_repair_jobs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: quote_repair_jobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.quote_repair_jobs_id_seq OWNED BY public.quote_repair_jobs.id;


--
-- Name: recall_event_repairs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recall_event_repairs (
    alert_event_id integer NOT NULL,
    prior_state jsonb NOT NULL
);


--
-- Name: rule_hits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.rule_hits (
    id integer NOT NULL,
    rule_id integer NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    message_id text NOT NULL,
    matched_keyword text DEFAULT ''::text NOT NULL,
    message_time integer,
    sender_uid text,
    sender_name text,
    created_at integer NOT NULL
);


--
-- Name: rule_hits_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.rule_hits_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: rule_hits_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.rule_hits_id_seq OWNED BY public.rule_hits.id;


--
-- Name: security_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_audit_events (
    id bigint NOT NULL,
    actor_user_id text,
    target_user_id text,
    action text NOT NULL,
    outcome text DEFAULT 'success'::text NOT NULL,
    ip_address text,
    user_agent text,
    detail_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at integer NOT NULL,
    CONSTRAINT security_audit_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'failure'::text])))
);


--
-- Name: security_audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.security_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: security_audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.security_audit_events_id_seq OWNED BY public.security_audit_events.id;


--
-- Name: telegram_ai_scopes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.telegram_ai_scopes (
    id integer NOT NULL,
    owner_user_id text NOT NULL,
    channel_config_id integer NOT NULL,
    telegram_chat_id text NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    prompt_profile_id text
);


--
-- Name: telegram_ai_scopes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.telegram_ai_scopes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: telegram_ai_scopes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.telegram_ai_scopes_id_seq OWNED BY public.telegram_ai_scopes.id;


--
-- Name: telegram_bots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.telegram_bots (
    id integer NOT NULL,
    label text NOT NULL,
    bot_token text NOT NULL,
    enabled integer DEFAULT 1 NOT NULL,
    proxy_type text DEFAULT ''::text NOT NULL,
    proxy_host text DEFAULT ''::text NOT NULL,
    proxy_port integer DEFAULT 0 NOT NULL,
    proxy_username text DEFAULT ''::text NOT NULL,
    proxy_password text DEFAULT ''::text NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    api_root text DEFAULT ''::text NOT NULL,
    default_target text DEFAULT ''::text NOT NULL,
    remarks text DEFAULT ''::text NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: telegram_bots_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.telegram_bots_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: telegram_bots_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.telegram_bots_id_seq OWNED BY public.telegram_bots.id;


--
-- Name: user_message_stats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_message_stats (
    account_id text NOT NULL,
    group_id text NOT NULL,
    sender_uid text NOT NULL,
    message_count integer DEFAULT 0 NOT NULL,
    last_message_time integer,
    updated_at integer NOT NULL
);


--
-- Name: user_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_profiles (
    uid text NOT NULL,
    screen_name text,
    gender text,
    birthday text,
    location text,
    education text,
    work_experience text,
    sunshine_credit integer,
    registered_at text,
    statuses_count integer,
    friends_count integer,
    followers_count integer,
    description text,
    profile_url text,
    avatar_url text,
    avatar_hd_url text,
    weibo_level integer,
    member_level integer,
    verified integer DEFAULT 0 NOT NULL,
    verified_type integer,
    verified_reason text,
    raw_json jsonb,
    scraped_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: user_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_sessions (
    id integer NOT NULL,
    user_id text NOT NULL,
    token_hash text NOT NULL,
    expires_at integer NOT NULL,
    last_seen_at integer NOT NULL,
    revoked_at integer,
    user_agent text,
    created_at integer NOT NULL
);


--
-- Name: user_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_sessions_id_seq OWNED BY public.user_sessions.id;


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    account_id text NOT NULL,
    uid text NOT NULL,
    screen_name text,
    profile_url text,
    avatar_url text,
    raw_json jsonb NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: viewer_account_instances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.viewer_account_instances (
    account_id text NOT NULL,
    instance_id uuid DEFAULT gen_random_uuid() NOT NULL,
    initial_xmin text NOT NULL
);


--
-- Name: viewer_account_purges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.viewer_account_purges (
    operation_id uuid NOT NULL,
    instance_id uuid,
    owner_user_id text NOT NULL,
    account_id text NOT NULL,
    profile_dir text NOT NULL,
    stamp bigint NOT NULL,
    result jsonb,
    settled boolean DEFAULT false NOT NULL
);


--
-- Name: viewer_send_receipts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.viewer_send_receipts (
    owner_user_id text NOT NULL,
    request_key text NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    request_hash text NOT NULL,
    operation text NOT NULL,
    state text NOT NULL,
    result jsonb,
    status_code integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL
);


--
-- Name: webim_inbox; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.webim_inbox (
    id bigint NOT NULL,
    account_id text NOT NULL,
    group_id text NOT NULL,
    digest text NOT NULL,
    payload text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_at integer DEFAULT 0 NOT NULL,
    target_misses integer DEFAULT 0 NOT NULL
);


--
-- Name: webim_inbox_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.webim_inbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: webim_inbox_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.webim_inbox_id_seq OWNED BY public.webim_inbox.id;


--
-- Name: weibo_emoji_assets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.weibo_emoji_assets (
    filename text NOT NULL,
    source_url text NOT NULL,
    content_type text NOT NULL,
    data bytea NOT NULL,
    fetched_at integer NOT NULL,
    CONSTRAINT weibo_emoji_assets_content_type_check CHECK ((content_type = ANY (ARRAY['image/png'::text, 'image/gif'::text]))),
    CONSTRAINT weibo_emoji_assets_filename_check CHECK ((filename ~* '^[A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(png|gif)$'::text))
);


--
-- Name: whitelist_grants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whitelist_grants (
    id integer NOT NULL,
    platform text NOT NULL,
    channel_config_id integer NOT NULL,
    chat_id text NOT NULL,
    chat_type text DEFAULT ''::text NOT NULL,
    display_name text DEFAULT ''::text NOT NULL,
    user_id text DEFAULT ''::text NOT NULL,
    user_name text DEFAULT ''::text NOT NULL,
    level text DEFAULT 'viewer'::text NOT NULL,
    source text DEFAULT 'backend'::text NOT NULL,
    auth_code_id integer,
    enabled integer DEFAULT 1 NOT NULL,
    verified_at integer,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    owner_user_id text NOT NULL
);


--
-- Name: whitelist_grants_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.whitelist_grants_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: whitelist_grants_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.whitelist_grants_id_seq OWNED BY public.whitelist_grants.id;


--
-- Name: worker_heartbeats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.worker_heartbeats (
    worker_key text NOT NULL,
    owner text NOT NULL,
    session_status text DEFAULT 'unknown'::text NOT NULL,
    breaker_state text DEFAULT 'closed'::text NOT NULL,
    last_beat_at integer NOT NULL,
    last_realtime_at integer,
    last_poll_ok_at integer,
    requests_last_min integer DEFAULT 0 NOT NULL,
    external_requests_pending integer DEFAULT 0 NOT NULL,
    counters_json jsonb,
    updated_at integer NOT NULL
);


--
-- Name: __drizzle_migrations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.__drizzle_migrations ALTER COLUMN id SET DEFAULT nextval('public.__drizzle_migrations_id_seq'::regclass);


--
-- Name: account_onboarding_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_onboarding_sessions ALTER COLUMN id SET DEFAULT nextval('public.account_onboarding_sessions_id_seq'::regclass);


--
-- Name: activity_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activity_logs ALTER COLUMN id SET DEFAULT nextval('public.activity_logs_id_seq'::regclass);


--
-- Name: ai_job_publications id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_job_publications ALTER COLUMN id SET DEFAULT nextval('public.ai_job_publications_id_seq'::regclass);


--
-- Name: alert_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events ALTER COLUMN id SET DEFAULT nextval('public.alert_events_id_seq'::regclass);


--
-- Name: api_token_audit_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_token_audit_logs ALTER COLUMN id SET DEFAULT nextval('public.api_token_audit_logs_id_seq'::regclass);


--
-- Name: api_tokens id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens ALTER COLUMN id SET DEFAULT nextval('public.api_tokens_id_seq'::regclass);


--
-- Name: auth_codes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_codes ALTER COLUMN id SET DEFAULT nextval('public.auth_codes_id_seq'::regclass);


--
-- Name: crawl_commands id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_commands ALTER COLUMN id SET DEFAULT nextval('public.crawl_commands_id_seq'::regclass);


--
-- Name: crawl_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_sessions ALTER COLUMN id SET DEFAULT nextval('public.crawl_sessions_id_seq'::regclass);


--
-- Name: discord_configs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discord_configs ALTER COLUMN id SET DEFAULT nextval('public.discord_configs_id_seq'::regclass);


--
-- Name: history_jobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.history_jobs ALTER COLUMN id SET DEFAULT nextval('public.history_jobs_id_seq'::regclass);


--
-- Name: message_assets id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_assets ALTER COLUMN id SET DEFAULT nextval('public.message_assets_id_seq'::regclass);


--
-- Name: monitor_rule_destinations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rule_destinations ALTER COLUMN id SET DEFAULT nextval('public.monitor_rule_destinations_id_seq'::regclass);


--
-- Name: monitor_rules id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rules ALTER COLUMN id SET DEFAULT nextval('public.monitor_rules_id_seq'::regclass);


--
-- Name: push_jobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs ALTER COLUMN id SET DEFAULT nextval('public.push_jobs_id_seq'::regclass);


--
-- Name: push_targets id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets ALTER COLUMN id SET DEFAULT nextval('public.push_targets_id_seq'::regclass);


--
-- Name: quote_repair_jobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quote_repair_jobs ALTER COLUMN id SET DEFAULT nextval('public.quote_repair_jobs_id_seq'::regclass);


--
-- Name: rule_hits id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_hits ALTER COLUMN id SET DEFAULT nextval('public.rule_hits_id_seq'::regclass);


--
-- Name: security_audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_audit_events ALTER COLUMN id SET DEFAULT nextval('public.security_audit_events_id_seq'::regclass);


--
-- Name: telegram_ai_scopes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes ALTER COLUMN id SET DEFAULT nextval('public.telegram_ai_scopes_id_seq'::regclass);


--
-- Name: telegram_bots id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_bots ALTER COLUMN id SET DEFAULT nextval('public.telegram_bots_id_seq'::regclass);


--
-- Name: user_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions ALTER COLUMN id SET DEFAULT nextval('public.user_sessions_id_seq'::regclass);


--
-- Name: webim_inbox id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webim_inbox ALTER COLUMN id SET DEFAULT nextval('public.webim_inbox_id_seq'::regclass);


--
-- Name: whitelist_grants id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whitelist_grants ALTER COLUMN id SET DEFAULT nextval('public.whitelist_grants_id_seq'::regclass);


--
-- Name: __drizzle_migrations __drizzle_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.__drizzle_migrations
    ADD CONSTRAINT __drizzle_migrations_pkey PRIMARY KEY (id);


--
-- Name: account_leases account_leases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_leases
    ADD CONSTRAINT account_leases_pkey PRIMARY KEY (account_id);


--
-- Name: account_onboarding_sessions account_onboarding_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_onboarding_sessions
    ADD CONSTRAINT account_onboarding_sessions_pkey PRIMARY KEY (id);


--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (account_id);


--
-- Name: activity_logs activity_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activity_logs
    ADD CONSTRAINT activity_logs_pkey PRIMARY KEY (id);


--
-- Name: ai_analysis_jobs ai_analysis_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT ai_analysis_jobs_pkey PRIMARY KEY (id);


--
-- Name: ai_job_publications ai_job_publications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_job_publications
    ADD CONSTRAINT ai_job_publications_pkey PRIMARY KEY (id);


--
-- Name: ai_prompt_profiles ai_prompt_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_prompt_profiles
    ADD CONSTRAINT ai_prompt_profiles_pkey PRIMARY KEY (id);


--
-- Name: ai_summary_schedule_runs ai_summary_schedule_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedule_runs
    ADD CONSTRAINT ai_summary_schedule_runs_pkey PRIMARY KEY (id);


--
-- Name: ai_summary_schedules ai_summary_schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedules
    ADD CONSTRAINT ai_summary_schedules_pkey PRIMARY KEY (id);


--
-- Name: alert_events alert_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events
    ADD CONSTRAINT alert_events_pkey PRIMARY KEY (id);


--
-- Name: api_token_audit_logs api_token_audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_token_audit_logs
    ADD CONSTRAINT api_token_audit_logs_pkey PRIMARY KEY (id);


--
-- Name: api_tokens api_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_pkey PRIMARY KEY (id);


--
-- Name: api_tokens api_tokens_token_hash_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_token_hash_unique UNIQUE (token_hash);


--
-- Name: app_users app_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_users
    ADD CONSTRAINT app_users_pkey PRIMARY KEY (id);


--
-- Name: app_users app_users_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_users
    ADD CONSTRAINT app_users_username_key UNIQUE (username);


--
-- Name: auth_codes auth_codes_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_codes
    ADD CONSTRAINT auth_codes_code_key UNIQUE (code);


--
-- Name: auth_codes auth_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_codes
    ADD CONSTRAINT auth_codes_pkey PRIMARY KEY (id);


--
-- Name: crawl_commands crawl_commands_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_commands
    ADD CONSTRAINT crawl_commands_pkey PRIMARY KEY (id);


--
-- Name: crawl_sessions crawl_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_sessions
    ADD CONSTRAINT crawl_sessions_pkey PRIMARY KEY (id);


--
-- Name: discord_configs discord_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discord_configs
    ADD CONSTRAINT discord_configs_pkey PRIMARY KEY (id);


--
-- Name: external_identities external_identities_issuer_subject_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_issuer_subject_pk PRIMARY KEY (issuer, subject);


--
-- Name: group_members group_members_account_id_group_id_uid_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_members
    ADD CONSTRAINT group_members_account_id_group_id_uid_pk PRIMARY KEY (account_id, group_id, uid);


--
-- Name: group_message_counts group_message_counts_account_id_group_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_message_counts
    ADD CONSTRAINT group_message_counts_account_id_group_id_pk PRIMARY KEY (account_id, group_id);


--
-- Name: group_read_positions group_read_positions_owner_user_id_account_id_group_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_read_positions
    ADD CONSTRAINT group_read_positions_owner_user_id_account_id_group_id_pk PRIMARY KEY (owner_user_id, account_id, group_id);


--
-- Name: groups groups_account_id_group_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_account_id_group_id_pk PRIMARY KEY (account_id, group_id);


--
-- Name: history_jobs history_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.history_jobs
    ADD CONSTRAINT history_jobs_pkey PRIMARY KEY (id);


--
-- Name: llm_saved_profiles llm_saved_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.llm_saved_profiles
    ADD CONSTRAINT llm_saved_profiles_pkey PRIMARY KEY (id);


--
-- Name: llm_settings llm_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.llm_settings
    ADD CONSTRAINT llm_settings_pkey PRIMARY KEY (id);


--
-- Name: market_data_settings market_data_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.market_data_settings
    ADD CONSTRAINT market_data_settings_pkey PRIMARY KEY (id);


--
-- Name: message_assets message_assets_account_id_group_id_message_id_asset_type_asset_; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_assets
    ADD CONSTRAINT message_assets_account_id_group_id_message_id_asset_type_asset_ UNIQUE (account_id, group_id, message_id, asset_type, asset_key);


--
-- Name: message_assets message_assets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_assets
    ADD CONSTRAINT message_assets_pkey PRIMARY KEY (id);


--
-- Name: message_embeddings message_embeddings_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_embeddings
    ADD CONSTRAINT message_embeddings_pk PRIMARY KEY (account_id, group_id, message_id);


--
-- Name: message_recalls message_recalls_account_id_group_id_message_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_recalls
    ADD CONSTRAINT message_recalls_account_id_group_id_message_id_pk PRIMARY KEY (account_id, group_id, message_id);


--
-- Name: messages messages_account_id_group_id_message_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_account_id_group_id_message_id_pk PRIMARY KEY (account_id, group_id, message_id);


--
-- Name: monitor_rule_destinations monitor_rule_destinations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rule_destinations
    ADD CONSTRAINT monitor_rule_destinations_pkey PRIMARY KEY (id);


--
-- Name: monitor_rules monitor_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rules
    ADD CONSTRAINT monitor_rules_pkey PRIMARY KEY (id);


--
-- Name: notification_channels notification_channels_platform_channel_config_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_channels
    ADD CONSTRAINT notification_channels_platform_channel_config_id_pk PRIMARY KEY (platform, channel_config_id);


--
-- Name: post_reads post_reads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_reads
    ADD CONSTRAINT post_reads_pkey PRIMARY KEY (id);


--
-- Name: proxy_cache proxy_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.proxy_cache
    ADD CONSTRAINT proxy_cache_pkey PRIMARY KEY (cache_key);


--
-- Name: push_jobs push_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_pkey PRIMARY KEY (id);


--
-- Name: push_targets push_targets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT push_targets_pkey PRIMARY KEY (id);


--
-- Name: quote_repair_jobs quote_repair_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quote_repair_jobs
    ADD CONSTRAINT quote_repair_jobs_pkey PRIMARY KEY (id);


--
-- Name: recall_event_repairs recall_event_repairs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recall_event_repairs
    ADD CONSTRAINT recall_event_repairs_pkey PRIMARY KEY (alert_event_id);


--
-- Name: rule_hits rule_hits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_hits
    ADD CONSTRAINT rule_hits_pkey PRIMARY KEY (id);


--
-- Name: security_audit_events security_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_audit_events
    ADD CONSTRAINT security_audit_events_pkey PRIMARY KEY (id);


--
-- Name: telegram_ai_scopes telegram_ai_scopes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes
    ADD CONSTRAINT telegram_ai_scopes_pkey PRIMARY KEY (id);


--
-- Name: telegram_bots telegram_bots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_bots
    ADD CONSTRAINT telegram_bots_pkey PRIMARY KEY (id);


--
-- Name: ai_analysis_jobs uq_ai_analysis_jobs_owner_id; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT uq_ai_analysis_jobs_owner_id UNIQUE (id, owner_user_id);


--
-- Name: ai_analysis_jobs uq_ai_analysis_jobs_owner_schedule_run; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT uq_ai_analysis_jobs_owner_schedule_run UNIQUE (owner_user_id, schedule_run_id);


--
-- Name: ai_job_publications uq_ai_job_publications_destination; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_job_publications
    ADD CONSTRAINT uq_ai_job_publications_destination UNIQUE (job_id, platform, channel_config_id, target_chat);


--
-- Name: ai_summary_schedule_runs uq_ai_summary_schedule_runs_schedule_date; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedule_runs
    ADD CONSTRAINT uq_ai_summary_schedule_runs_schedule_date UNIQUE (schedule_id, run_date);


--
-- Name: alert_events uq_alert_events_msg; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events
    ADD CONSTRAINT uq_alert_events_msg UNIQUE (account_id, group_id, message_id);


--
-- Name: monitor_rule_destinations uq_monitor_rule_destinations_rule_target; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rule_destinations
    ADD CONSTRAINT uq_monitor_rule_destinations_rule_target UNIQUE (rule_id, target_id);


--
-- Name: monitor_rules uq_monitor_rules_destination_scope; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rules
    ADD CONSTRAINT uq_monitor_rules_destination_scope UNIQUE (id, owner_user_id, platform);


--
-- Name: notification_channels uq_notification_channels_scope; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_channels
    ADD CONSTRAINT uq_notification_channels_scope UNIQUE (platform, channel_config_id, owner_user_id);


--
-- Name: push_jobs uq_push_jobs_alert_destination; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT uq_push_jobs_alert_destination UNIQUE (alert_event_id, destination_id);


--
-- Name: push_targets uq_push_targets_destination_scope; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT uq_push_targets_destination_scope UNIQUE (id, owner_user_id, platform);


--
-- Name: push_targets uq_push_targets_platform_channel_chat; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT uq_push_targets_platform_channel_chat UNIQUE (platform, channel_config_id, chat_id);


--
-- Name: push_targets uq_push_targets_rule_scope; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT uq_push_targets_rule_scope UNIQUE (id, owner_user_id, platform, channel_config_id);


--
-- Name: rule_hits uq_rule_hits_rule_message_keyword; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_hits
    ADD CONSTRAINT uq_rule_hits_rule_message_keyword UNIQUE (rule_id, account_id, group_id, message_id, matched_keyword);


--
-- Name: telegram_ai_scopes uq_telegram_ai_scopes_chat; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes
    ADD CONSTRAINT uq_telegram_ai_scopes_chat UNIQUE (channel_config_id, telegram_chat_id);


--
-- Name: whitelist_grants uq_whitelist_grants_platform_channel_chat_user; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whitelist_grants
    ADD CONSTRAINT uq_whitelist_grants_platform_channel_chat_user UNIQUE (platform, channel_config_id, chat_id, user_id);


--
-- Name: user_message_stats user_message_stats_account_id_group_id_sender_uid_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_message_stats
    ADD CONSTRAINT user_message_stats_account_id_group_id_sender_uid_pk PRIMARY KEY (account_id, group_id, sender_uid);


--
-- Name: user_profiles user_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_profiles
    ADD CONSTRAINT user_profiles_pkey PRIMARY KEY (uid);


--
-- Name: user_sessions user_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_pkey PRIMARY KEY (id);


--
-- Name: user_sessions user_sessions_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_token_hash_key UNIQUE (token_hash);


--
-- Name: users users_account_id_uid_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_account_id_uid_pk PRIMARY KEY (account_id, uid);


--
-- Name: viewer_account_instances viewer_account_instances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.viewer_account_instances
    ADD CONSTRAINT viewer_account_instances_pkey PRIMARY KEY (account_id);


--
-- Name: viewer_account_purges viewer_account_purges_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.viewer_account_purges
    ADD CONSTRAINT viewer_account_purges_pkey PRIMARY KEY (operation_id);


--
-- Name: viewer_send_receipts viewer_send_receipts_owner_user_id_request_key_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.viewer_send_receipts
    ADD CONSTRAINT viewer_send_receipts_owner_user_id_request_key_pk PRIMARY KEY (owner_user_id, request_key);


--
-- Name: webim_inbox webim_inbox_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webim_inbox
    ADD CONSTRAINT webim_inbox_pkey PRIMARY KEY (id);


--
-- Name: weibo_emoji_assets weibo_emoji_assets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.weibo_emoji_assets
    ADD CONSTRAINT weibo_emoji_assets_pkey PRIMARY KEY (filename);


--
-- Name: whitelist_grants whitelist_grants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whitelist_grants
    ADD CONSTRAINT whitelist_grants_pkey PRIMARY KEY (id);


--
-- Name: worker_heartbeats worker_heartbeats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.worker_heartbeats
    ADD CONSTRAINT worker_heartbeats_pkey PRIMARY KEY (worker_key);


--
-- Name: idx_accounts_archived_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_accounts_archived_updated ON public.accounts USING btree (archived_at, updated_at DESC, account_id);


--
-- Name: idx_accounts_owner_archived; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_accounts_owner_archived ON public.accounts USING btree (owner_user_id, archived_at, updated_at);


--
-- Name: idx_accounts_owner_display_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_accounts_owner_display_order ON public.accounts USING btree (owner_user_id, display_order, account_id);


--
-- Name: idx_activity_logs_chat_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activity_logs_chat_created ON public.activity_logs USING btree (chat_id, created_at);


--
-- Name: idx_activity_logs_kind_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activity_logs_kind_created ON public.activity_logs USING btree (kind, created_at);


--
-- Name: idx_activity_logs_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activity_logs_owner ON public.activity_logs USING btree (owner_user_id, created_at);


--
-- Name: idx_ai_analysis_jobs_owner_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_analysis_jobs_owner_updated ON public.ai_analysis_jobs USING btree (owner_user_id, updated_at);


--
-- Name: idx_ai_analysis_jobs_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_analysis_jobs_status_created ON public.ai_analysis_jobs USING btree (status, created_at);


--
-- Name: idx_ai_job_publications_claim; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_job_publications_claim ON public.ai_job_publications USING btree (platform, status, next_retry_at, created_at);


--
-- Name: idx_ai_job_publications_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_job_publications_owner ON public.ai_job_publications USING btree (owner_user_id, created_at);


--
-- Name: idx_ai_summary_schedule_runs_runnable; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_summary_schedule_runs_runnable ON public.ai_summary_schedule_runs USING btree (status, next_attempt_at, created_at);


--
-- Name: idx_ai_summary_schedule_runs_schedule_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_summary_schedule_runs_schedule_date ON public.ai_summary_schedule_runs USING btree (schedule_id, run_date);


--
-- Name: idx_ai_summary_schedules_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_summary_schedules_due ON public.ai_summary_schedules USING btree (enabled, next_run_date);


--
-- Name: idx_ai_summary_schedules_owner_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_summary_schedules_owner_updated ON public.ai_summary_schedules USING btree (owner_user_id, updated_at, id);


--
-- Name: idx_alert_events_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_claimable ON public.alert_events USING btree (id) WHERE (status = ANY (ARRAY['pending'::text, 'processing'::text]));


--
-- Name: idx_alert_events_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_status ON public.alert_events USING btree (status);


--
-- Name: idx_api_token_audit_token_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_token_audit_token_created ON public.api_token_audit_logs USING btree (token_id, created_at DESC, id DESC);


--
-- Name: idx_api_token_audit_token_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_token_audit_token_status_created ON public.api_token_audit_logs USING btree (token_id, status_code, created_at DESC);


--
-- Name: idx_api_tokens_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_tokens_active ON public.api_tokens USING btree (revoked_at, expires_at);


--
-- Name: idx_api_tokens_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_tokens_created ON public.api_tokens USING btree (created_at);


--
-- Name: idx_api_tokens_owner_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_tokens_owner_created ON public.api_tokens USING btree (owner_user_id, created_at);


--
-- Name: idx_app_users_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_app_users_status_created ON public.app_users USING btree (status, created_at);


--
-- Name: idx_auth_codes_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_auth_codes_owner ON public.auth_codes USING btree (owner_user_id, id);


--
-- Name: idx_crawl_commands_claim; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crawl_commands_claim ON public.crawl_commands USING btree (status, account_id, created_at);


--
-- Name: idx_crawl_sessions_account_group_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crawl_sessions_account_group_id ON public.crawl_sessions USING btree (account_id, group_id, id);


--
-- Name: idx_discord_configs_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discord_configs_enabled ON public.discord_configs USING btree (enabled);


--
-- Name: idx_discord_configs_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discord_configs_owner ON public.discord_configs USING btree (owner_user_id, id);


--
-- Name: idx_external_identities_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_external_identities_user ON public.external_identities USING btree (user_id);


--
-- Name: idx_group_members_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_group_members_uid ON public.group_members USING btree (uid);


--
-- Name: idx_groups_account_display_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_groups_account_display_order ON public.groups USING btree (account_id, display_order);


--
-- Name: idx_history_jobs_account_group_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_history_jobs_account_group_updated ON public.history_jobs USING btree (account_id, group_id, updated_at);


--
-- Name: idx_history_jobs_claim; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_history_jobs_claim ON public.history_jobs USING btree (account_id, status, next_run_at);


--
-- Name: idx_history_jobs_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_history_jobs_status_created ON public.history_jobs USING btree (status, created_at);


--
-- Name: idx_history_jobs_updated_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_history_jobs_updated_id ON public.history_jobs USING btree (updated_at, id);


--
-- Name: idx_llm_saved_profiles_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_saved_profiles_updated ON public.llm_saved_profiles USING btree (updated_at, id);


--
-- Name: idx_message_assets_audio_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_assets_audio_keys ON public.message_assets USING btree (account_id, group_id, message_id) WHERE ((asset_type = 'audio'::text) OR ((asset_type = 'fid'::text) AND (title = '__weibo_audio__'::text)));


--
-- Name: idx_message_assets_missing_fid; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_assets_missing_fid ON public.message_assets USING btree (account_id, message_id DESC) WHERE ((asset_type = 'fid'::text) AND ((url IS NULL) OR (url = ''::text)));


--
-- Name: idx_message_embeddings_cosine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_embeddings_cosine ON public.message_embeddings USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: idx_message_embeddings_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_embeddings_model ON public.message_embeddings USING btree (model, status);


--
-- Name: idx_message_embeddings_work; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_embeddings_work ON public.message_embeddings USING btree (status, next_retry_at, updated_at);


--
-- Name: idx_messages_account_group_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_account_group_time ON public.messages USING btree (account_id, group_id, message_time);


--
-- Name: idx_messages_alert_eligible; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_alert_eligible ON public.messages USING btree (inserted_at) WHERE (alert_eligible = 1);


--
-- Name: idx_messages_content_bigrams; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_content_bigrams ON public.messages USING gin (public.weibogroup_text_bigrams(content)) WHERE ((is_deleted = 0) AND (content IS NOT NULL));


--
-- Name: idx_messages_content_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_content_search ON public.messages USING btree (account_id, group_id, "left"(content, 256) text_pattern_ops) WHERE (content IS NOT NULL);


--
-- Name: idx_messages_content_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_content_trgm ON public.messages USING gin (content public.gin_trgm_ops);


--
-- Name: idx_messages_legacy_quote_tail_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_legacy_quote_tail_search ON public.messages USING btree (account_id, group_id, "left"(split_part(content, ((('」'::text || chr(10)) || '- - - - - - - - - - - - - - -'::text) || chr(10)), '-1'::integer), 256) text_pattern_ops) WHERE (content ~~ '「%'::text);


--
-- Name: idx_messages_outbox_scan; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_outbox_scan ON public.messages USING btree (account_id, group_id, message_id, alert_eligible, is_deleted);


--
-- Name: idx_messages_quote_content_depth_0_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_0_search ON public.messages USING btree (account_id, group_id, "left"((quote ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((quote ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_0_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_0_truncated_search ON public.messages USING btree (account_id, group_id, "left"((quote ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((quote ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_10_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_10_search ON public.messages USING btree (account_id, group_id, "left"((((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_10_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_10_truncated_search ON public.messages USING btree (account_id, group_id, "left"((((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_1_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_1_search ON public.messages USING btree (account_id, group_id, "left"(((quote -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((quote -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_1_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_1_truncated_search ON public.messages USING btree (account_id, group_id, "left"(((quote -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((quote -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_2_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_2_search ON public.messages USING btree (account_id, group_id, "left"((((quote -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((quote -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_2_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_2_truncated_search ON public.messages USING btree (account_id, group_id, "left"((((quote -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((quote -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_3_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_3_search ON public.messages USING btree (account_id, group_id, "left"(((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_3_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_3_truncated_search ON public.messages USING btree (account_id, group_id, "left"(((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_4_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_4_search ON public.messages USING btree (account_id, group_id, "left"((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_4_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_4_truncated_search ON public.messages USING btree (account_id, group_id, "left"((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_5_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_5_search ON public.messages USING btree (account_id, group_id, "left"(((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_5_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_5_truncated_search ON public.messages USING btree (account_id, group_id, "left"(((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_6_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_6_search ON public.messages USING btree (account_id, group_id, "left"((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_6_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_6_truncated_search ON public.messages USING btree (account_id, group_id, "left"((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_7_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_7_search ON public.messages USING btree (account_id, group_id, "left"(((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_7_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_7_truncated_search ON public.messages USING btree (account_id, group_id, "left"(((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_8_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_8_search ON public.messages USING btree (account_id, group_id, "left"((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_8_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_8_truncated_search ON public.messages USING btree (account_id, group_id, "left"((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE ((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_content_depth_9_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_9_search ON public.messages USING btree (account_id, group_id, "left"(((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) IS NOT NULL);


--
-- Name: idx_messages_quote_content_depth_9_truncated_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_content_depth_9_truncated_search ON public.messages USING btree (account_id, group_id, "left"(((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text), 256) text_pattern_ops) WHERE (((((((((((quote -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) -> 'nested'::text) ->> 'quotedContent'::text) ~~ '%…'::text);


--
-- Name: idx_messages_quote_text_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_quote_text_search ON public.messages USING btree (account_id, group_id, "left"((quote ->> 'text'::text), 256) text_pattern_ops) WHERE ((quote IS NOT NULL) AND ((quote ->> 'text'::text) IS NOT NULL));


--
-- Name: idx_messages_sender; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_sender ON public.messages USING btree (account_id, sender_uid);


--
-- Name: idx_messages_sender_bigrams; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_sender_bigrams ON public.messages USING gin (((public.weibogroup_text_bigrams(sender_name) || public.weibogroup_text_bigrams(sender_uid)))) WHERE (is_deleted = 0);


--
-- Name: idx_messages_sender_name_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_sender_name_trgm ON public.messages USING gin (sender_name public.gin_trgm_ops);


--
-- Name: idx_messages_sender_stats_range; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_sender_stats_range ON public.messages USING btree (account_id, group_id, message_time, sender_uid) WHERE ((is_deleted = 0) AND (is_system = 0) AND (char_length(sender_uid) <= 128));


--
-- Name: idx_messages_sender_uid_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_sender_uid_trgm ON public.messages USING gin (sender_uid public.gin_trgm_ops);


--
-- Name: idx_messages_trash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_trash ON public.messages USING btree (is_deleted, deleted_at DESC, account_id, group_id, message_id);


--
-- Name: idx_messages_unlinked_quote_content; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_unlinked_quote_content ON public.messages USING btree (account_id, group_id, ((quote ->> 'quotedContent'::text))) WHERE ((quote IS NOT NULL) AND ((quote ->> 'messageId'::text) IS NULL));


--
-- Name: idx_messages_visible_long_sender_names; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_long_sender_names ON public.messages USING btree (account_id, group_id, message_time, message_id) WHERE ((is_deleted = 0) AND (char_length(sender_name) > 128));


--
-- Name: idx_messages_visible_long_sender_uids; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_long_sender_uids ON public.messages USING btree (account_id, group_id, message_time, message_id) WHERE ((is_deleted = 0) AND (char_length(sender_uid) > 128));


--
-- Name: idx_messages_visible_media; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_media ON public.messages USING btree (account_id, group_id, media_type) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_media_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_media_keys ON public.messages USING btree (account_id, group_id, media_type, message_time, message_id) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_mid_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_mid_order ON public.messages USING btree (account_id, group_id, (
CASE
    WHEN ((message_id <> ''::text) AND (translate(message_id, '0123456789'::text, ''::text) = ''::text)) THEN ((('0:'::text || lpad((length(COALESCE(NULLIF(ltrim(message_id, '0'::text), ''::text), '0'::text)))::text, 10, '0'::text)) || ':'::text) || COALESCE(NULLIF(ltrim(message_id, '0'::text), ''::text), '0'::text))
    ELSE ('1:'::text || message_id)
END) DESC, message_id DESC) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_order ON public.messages USING btree (account_id, group_id, COALESCE(message_time, 0) DESC, (
CASE
    WHEN ((message_id <> ''::text) AND (translate(message_id, '0123456789'::text, ''::text) = ''::text)) THEN ((('0:'::text || lpad((length(COALESCE(NULLIF(ltrim(message_id, '0'::text), ''::text), '0'::text)))::text, 10, '0'::text)) || ':'::text) || COALESCE(NULLIF(ltrim(message_id, '0'::text), ''::text), '0'::text))
    ELSE ('1:'::text || message_id)
END) DESC, message_id DESC) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_sender_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_sender_keys ON public.messages USING btree (account_id, sender_uid, group_id, message_time, message_id) WHERE ((is_deleted = 0) AND (char_length(sender_uid) <= 128));


--
-- Name: idx_messages_visible_sender_name_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_sender_name_keys ON public.messages USING btree (account_id, group_id, sender_name, message_time, message_id) WHERE ((is_deleted = 0) AND (char_length(sender_name) <= 128));


--
-- Name: idx_messages_visible_system; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_system ON public.messages USING btree (account_id, group_id, is_system) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_system_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_system_keys ON public.messages USING btree (account_id, group_id, is_system, message_time, message_id) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_time ON public.messages USING btree (account_id, group_id, message_time) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_type ON public.messages USING btree (account_id, group_id, message_type) WHERE (is_deleted = 0);


--
-- Name: idx_messages_visible_type_keys; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_visible_type_keys ON public.messages USING btree (account_id, group_id, message_type, message_time, message_id) WHERE (is_deleted = 0);


--
-- Name: idx_monitor_rule_destinations_rule_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_monitor_rule_destinations_rule_enabled ON public.monitor_rule_destinations USING btree (rule_id, enabled);


--
-- Name: idx_monitor_rule_destinations_target; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_monitor_rule_destinations_target ON public.monitor_rule_destinations USING btree (target_id);


--
-- Name: idx_monitor_rules_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_monitor_rules_owner ON public.monitor_rules USING btree (owner_user_id, id);


--
-- Name: idx_monitor_rules_platform_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_monitor_rules_platform_enabled ON public.monitor_rules USING btree (platform, enabled);


--
-- Name: idx_notification_channels_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notification_channels_owner ON public.notification_channels USING btree (owner_user_id, deleted_at, platform, channel_config_id);


--
-- Name: idx_onboarding_owner_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_owner_created ON public.account_onboarding_sessions USING btree (owner_user_id, created_at);


--
-- Name: idx_onboarding_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_status_created ON public.account_onboarding_sessions USING btree (status, created_at);


--
-- Name: idx_post_reads_expiry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_post_reads_expiry ON public.post_reads USING btree (expires_at);


--
-- Name: idx_proxy_cache_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_proxy_cache_expires ON public.proxy_cache USING btree (expires_at);


--
-- Name: idx_push_jobs_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_jobs_owner ON public.push_jobs USING btree (owner_user_id, created_at);


--
-- Name: idx_push_jobs_platform_channel_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_jobs_platform_channel_created ON public.push_jobs USING btree (platform, channel_config_id, created_at);


--
-- Name: idx_push_jobs_platform_status_retry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_jobs_platform_status_retry ON public.push_jobs USING btree (platform, status, next_retry_at);


--
-- Name: idx_push_targets_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_targets_owner ON public.push_targets USING btree (owner_user_id, id);


--
-- Name: idx_push_targets_platform_channel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_targets_platform_channel ON public.push_targets USING btree (platform, channel_config_id, enabled);


--
-- Name: idx_quote_repair_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_quote_repair_due ON public.quote_repair_jobs USING btree (next_run_at, id);


--
-- Name: idx_rule_hits_rule_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_rule_hits_rule_time ON public.rule_hits USING btree (rule_id, message_time);


--
-- Name: idx_security_audit_action_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_audit_action_created ON public.security_audit_events USING btree (action, created_at);


--
-- Name: idx_security_audit_actor_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_audit_actor_created ON public.security_audit_events USING btree (actor_user_id, created_at);


--
-- Name: idx_security_audit_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_audit_created ON public.security_audit_events USING btree (created_at, id);


--
-- Name: idx_security_audit_target_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_audit_target_created ON public.security_audit_events USING btree (target_user_id, created_at);


--
-- Name: idx_telegram_ai_scopes_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_telegram_ai_scopes_owner ON public.telegram_ai_scopes USING btree (owner_user_id, channel_config_id);


--
-- Name: idx_telegram_bots_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_telegram_bots_owner ON public.telegram_bots USING btree (owner_user_id, id);


--
-- Name: idx_user_message_stats_rank; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_message_stats_rank ON public.user_message_stats USING btree (account_id, group_id, message_count DESC, sender_uid);


--
-- Name: idx_user_profiles_screen_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_profiles_screen_name ON public.user_profiles USING btree (screen_name);


--
-- Name: idx_user_sessions_user_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_sessions_user_active ON public.user_sessions USING btree (user_id, revoked_at, expires_at);


--
-- Name: idx_users_screen_name_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_screen_name_trgm ON public.users USING gin (screen_name public.gin_trgm_ops);


--
-- Name: idx_viewer_purges_owner_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_viewer_purges_owner_account ON public.viewer_account_purges USING btree (owner_user_id, account_id);


--
-- Name: idx_viewer_purges_pending_profile; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_viewer_purges_pending_profile ON public.viewer_account_purges USING btree (profile_dir) WHERE (NOT settled);


--
-- Name: idx_viewer_send_unsettled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_viewer_send_unsettled ON public.viewer_send_receipts USING btree (state, created_at);


--
-- Name: idx_webim_inbox_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_webim_inbox_due ON public.webim_inbox USING btree (account_id, group_id, (((attempts > 0) OR (target_misses > 0))), next_at, id) WHERE (attempts < 12);


--
-- Name: idx_weibo_emoji_assets_fetched; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_weibo_emoji_assets_fetched ON public.weibo_emoji_assets USING btree (fetched_at);


--
-- Name: idx_whitelist_grants_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_whitelist_grants_owner ON public.whitelist_grants USING btree (owner_user_id, id);


--
-- Name: idx_whitelist_grants_scope; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_whitelist_grants_scope ON public.whitelist_grants USING btree (platform, channel_config_id, chat_id, enabled);


--
-- Name: uq_accounts_config_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_accounts_config_id ON public.accounts USING btree (config_id) WHERE (config_id IS NOT NULL);


--
-- Name: uq_accounts_profile_dir; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_accounts_profile_dir ON public.accounts USING btree (profile_dir);


--
-- Name: uq_ai_prompt_profiles_owner_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_ai_prompt_profiles_owner_default ON public.ai_prompt_profiles USING btree (owner_user_id) WHERE (is_default = 1);


--
-- Name: uq_ai_prompt_profiles_owner_name_ci; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_ai_prompt_profiles_owner_name_ci ON public.ai_prompt_profiles USING btree (owner_user_id, lower(name));


--
-- Name: uq_crawl_commands_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_crawl_commands_active ON public.crawl_commands USING btree (account_id, group_id, kind) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]));


--
-- Name: uq_history_jobs_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_history_jobs_active ON public.history_jobs USING btree (account_id, group_id, job_kind) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'canceling'::text])) AND (job_kind <> 'catchup'::text));


--
-- Name: uq_history_jobs_active_catchup; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_history_jobs_active_catchup ON public.history_jobs USING btree (session_id) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'canceling'::text])) AND (job_kind = 'catchup'::text));


--
-- Name: uq_post_reads_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_post_reads_active ON public.post_reads USING btree (account_id, owner_user_id, url) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]));


--
-- Name: uq_quote_repair_message; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_quote_repair_message ON public.quote_repair_jobs USING btree (account_id, group_id, message_id);


--
-- Name: uq_webim_inbox_event; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_webim_inbox_event ON public.webim_inbox USING btree (account_id, group_id, digest);


--
-- Name: messages_sender_lengths; Type: STATISTICS; Schema: public; Owner: -
--

CREATE STATISTICS public.messages_sender_lengths ON char_length(sender_name), char_length(sender_uid) FROM public.messages;


--
-- Name: messages messages_group_message_counts; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER messages_group_message_counts AFTER INSERT OR DELETE OR UPDATE OF account_id, group_id, is_deleted ON public.messages FOR EACH ROW EXECUTE FUNCTION public.update_group_message_counts();


--
-- Name: messages messages_user_message_stats; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER messages_user_message_stats AFTER INSERT OR DELETE OR UPDATE ON public.messages FOR EACH ROW EXECUTE FUNCTION public.update_user_message_stats();


--
-- Name: accounts register_viewer_account_instance; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER register_viewer_account_instance AFTER INSERT ON public.accounts FOR EACH ROW EXECUTE FUNCTION public.register_viewer_account_instance();


--
-- Name: account_onboarding_sessions account_onboarding_sessions_target_account_id_accounts_account_; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_onboarding_sessions
    ADD CONSTRAINT account_onboarding_sessions_target_account_id_accounts_account_ FOREIGN KEY (target_account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: accounts accounts_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: activity_logs activity_logs_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activity_logs
    ADD CONSTRAINT activity_logs_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: ai_analysis_jobs ai_analysis_jobs_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT ai_analysis_jobs_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: ai_analysis_jobs ai_analysis_jobs_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT ai_analysis_jobs_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: ai_analysis_jobs ai_analysis_jobs_schedule_run_id_ai_summary_schedule_runs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_analysis_jobs
    ADD CONSTRAINT ai_analysis_jobs_schedule_run_id_ai_summary_schedule_runs_id_fk FOREIGN KEY (schedule_run_id) REFERENCES public.ai_summary_schedule_runs(id) ON DELETE SET NULL;


--
-- Name: ai_job_publications ai_job_publications_job_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_job_publications
    ADD CONSTRAINT ai_job_publications_job_fk FOREIGN KEY (job_id, owner_user_id) REFERENCES public.ai_analysis_jobs(id, owner_user_id) ON DELETE CASCADE;


--
-- Name: ai_job_publications ai_job_publications_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_job_publications
    ADD CONSTRAINT ai_job_publications_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: ai_prompt_profiles ai_prompt_profiles_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_prompt_profiles
    ADD CONSTRAINT ai_prompt_profiles_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: ai_summary_schedule_runs ai_summary_schedule_runs_job_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedule_runs
    ADD CONSTRAINT ai_summary_schedule_runs_job_fk FOREIGN KEY (job_id) REFERENCES public.ai_analysis_jobs(id) ON DELETE SET NULL;


--
-- Name: ai_summary_schedule_runs ai_summary_schedule_runs_schedule_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedule_runs
    ADD CONSTRAINT ai_summary_schedule_runs_schedule_fk FOREIGN KEY (schedule_id) REFERENCES public.ai_summary_schedules(id) ON DELETE CASCADE;


--
-- Name: ai_summary_schedules ai_summary_schedules_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedules
    ADD CONSTRAINT ai_summary_schedules_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: ai_summary_schedules ai_summary_schedules_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedules
    ADD CONSTRAINT ai_summary_schedules_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: ai_summary_schedules ai_summary_schedules_prompt_profile_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_summary_schedules
    ADD CONSTRAINT ai_summary_schedules_prompt_profile_fk FOREIGN KEY (prompt_profile_id) REFERENCES public.ai_prompt_profiles(id) ON DELETE SET NULL;


--
-- Name: alert_events alert_events_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events
    ADD CONSTRAINT alert_events_message_fk FOREIGN KEY (account_id, group_id, message_id) REFERENCES public.messages(account_id, group_id, message_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: api_token_audit_logs api_token_audit_token_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_token_audit_logs
    ADD CONSTRAINT api_token_audit_token_fk FOREIGN KEY (token_id) REFERENCES public.api_tokens(id) ON DELETE CASCADE;


--
-- Name: api_tokens api_tokens_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: auth_codes auth_codes_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_codes
    ADD CONSTRAINT auth_codes_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: crawl_commands crawl_commands_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_commands
    ADD CONSTRAINT crawl_commands_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: crawl_sessions crawl_sessions_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_sessions
    ADD CONSTRAINT crawl_sessions_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: discord_configs discord_configs_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discord_configs
    ADD CONSTRAINT discord_configs_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: external_identities external_identities_user_id_app_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_user_id_app_users_id_fk FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: group_members group_members_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_members
    ADD CONSTRAINT group_members_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: group_message_counts group_message_counts_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_message_counts
    ADD CONSTRAINT group_message_counts_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: group_read_positions group_read_positions_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_read_positions
    ADD CONSTRAINT group_read_positions_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: group_read_positions group_read_positions_owner_user_id_app_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_read_positions
    ADD CONSTRAINT group_read_positions_owner_user_id_app_users_id_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: groups groups_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_account_fk FOREIGN KEY (account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: history_jobs history_jobs_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.history_jobs
    ADD CONSTRAINT history_jobs_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: history_jobs history_jobs_retry_of_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.history_jobs
    ADD CONSTRAINT history_jobs_retry_of_fk FOREIGN KEY (retry_of_job_id) REFERENCES public.history_jobs(id) ON DELETE SET NULL;


--
-- Name: llm_settings llm_settings_active_profile_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.llm_settings
    ADD CONSTRAINT llm_settings_active_profile_fk FOREIGN KEY (active_profile_id) REFERENCES public.llm_saved_profiles(id) ON DELETE SET NULL;


--
-- Name: message_assets message_assets_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_assets
    ADD CONSTRAINT message_assets_message_fk FOREIGN KEY (account_id, group_id, message_id) REFERENCES public.messages(account_id, group_id, message_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: message_embeddings message_embeddings_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_embeddings
    ADD CONSTRAINT message_embeddings_message_fk FOREIGN KEY (account_id, group_id, message_id) REFERENCES public.messages(account_id, group_id, message_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: message_recalls message_recalls_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_recalls
    ADD CONSTRAINT message_recalls_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: messages messages_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: monitor_rule_destinations monitor_rule_destinations_rule_scope_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rule_destinations
    ADD CONSTRAINT monitor_rule_destinations_rule_scope_fk FOREIGN KEY (rule_id, owner_user_id, platform) REFERENCES public.monitor_rules(id, owner_user_id, platform) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: monitor_rule_destinations monitor_rule_destinations_target_scope_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rule_destinations
    ADD CONSTRAINT monitor_rule_destinations_target_scope_fk FOREIGN KEY (target_id, owner_user_id, platform) REFERENCES public.push_targets(id, owner_user_id, platform) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: monitor_rules monitor_rules_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitor_rules
    ADD CONSTRAINT monitor_rules_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: notification_channels notification_channels_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_channels
    ADD CONSTRAINT notification_channels_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: account_onboarding_sessions onboarding_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_onboarding_sessions
    ADD CONSTRAINT onboarding_account_fk FOREIGN KEY (account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: account_onboarding_sessions onboarding_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_onboarding_sessions
    ADD CONSTRAINT onboarding_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: post_reads post_reads_account_id_accounts_account_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_reads
    ADD CONSTRAINT post_reads_account_id_accounts_account_id_fk FOREIGN KEY (account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: post_reads post_reads_owner_user_id_app_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_reads
    ADD CONSTRAINT post_reads_owner_user_id_app_users_id_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: push_jobs push_jobs_alert_event_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_alert_event_fk FOREIGN KEY (alert_event_id) REFERENCES public.alert_events(id) ON DELETE CASCADE;


--
-- Name: push_jobs push_jobs_channel_scope_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_channel_scope_fk FOREIGN KEY (platform, channel_config_id, owner_user_id) REFERENCES public.notification_channels(platform, channel_config_id, owner_user_id) ON UPDATE CASCADE;


--
-- Name: push_jobs push_jobs_destination_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_destination_fk FOREIGN KEY (destination_id) REFERENCES public.monitor_rule_destinations(id) ON DELETE SET NULL;


--
-- Name: push_jobs push_jobs_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: push_jobs push_jobs_rule_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_jobs
    ADD CONSTRAINT push_jobs_rule_fk FOREIGN KEY (rule_id) REFERENCES public.monitor_rules(id) ON DELETE SET NULL;


--
-- Name: push_targets push_targets_channel_scope_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT push_targets_channel_scope_fk FOREIGN KEY (platform, channel_config_id, owner_user_id) REFERENCES public.notification_channels(platform, channel_config_id, owner_user_id) ON UPDATE CASCADE;


--
-- Name: push_targets push_targets_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_targets
    ADD CONSTRAINT push_targets_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: quote_repair_jobs quote_repair_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quote_repair_jobs
    ADD CONSTRAINT quote_repair_message_fk FOREIGN KEY (account_id, group_id, message_id) REFERENCES public.messages(account_id, group_id, message_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: recall_event_repairs recall_event_repairs_alert_event_id_alert_events_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recall_event_repairs
    ADD CONSTRAINT recall_event_repairs_alert_event_id_alert_events_id_fk FOREIGN KEY (alert_event_id) REFERENCES public.alert_events(id) ON DELETE CASCADE;


--
-- Name: rule_hits rule_hits_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_hits
    ADD CONSTRAINT rule_hits_message_fk FOREIGN KEY (account_id, group_id, message_id) REFERENCES public.messages(account_id, group_id, message_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: rule_hits rule_hits_rule_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_hits
    ADD CONSTRAINT rule_hits_rule_fk FOREIGN KEY (rule_id) REFERENCES public.monitor_rules(id) ON DELETE CASCADE;


--
-- Name: security_audit_events security_audit_actor_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_audit_events
    ADD CONSTRAINT security_audit_actor_user_fk FOREIGN KEY (actor_user_id) REFERENCES public.app_users(id) ON DELETE SET NULL;


--
-- Name: security_audit_events security_audit_target_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_audit_events
    ADD CONSTRAINT security_audit_target_user_fk FOREIGN KEY (target_user_id) REFERENCES public.app_users(id) ON DELETE SET NULL;


--
-- Name: telegram_ai_scopes telegram_ai_scopes_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes
    ADD CONSTRAINT telegram_ai_scopes_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: telegram_ai_scopes telegram_ai_scopes_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes
    ADD CONSTRAINT telegram_ai_scopes_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: telegram_ai_scopes telegram_ai_scopes_prompt_profile_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_ai_scopes
    ADD CONSTRAINT telegram_ai_scopes_prompt_profile_fk FOREIGN KEY (prompt_profile_id) REFERENCES public.ai_prompt_profiles(id) ON DELETE SET NULL;


--
-- Name: telegram_bots telegram_bots_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_bots
    ADD CONSTRAINT telegram_bots_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- Name: user_message_stats user_message_stats_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_message_stats
    ADD CONSTRAINT user_message_stats_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: user_sessions user_sessions_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_user_fk FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: users users_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_account_fk FOREIGN KEY (account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: viewer_account_instances viewer_account_instances_account_id_accounts_account_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.viewer_account_instances
    ADD CONSTRAINT viewer_account_instances_account_id_accounts_account_id_fk FOREIGN KEY (account_id) REFERENCES public.accounts(account_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: webim_inbox webim_inbox_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webim_inbox
    ADD CONSTRAINT webim_inbox_group_fk FOREIGN KEY (account_id, group_id) REFERENCES public.groups(account_id, group_id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: whitelist_grants whitelist_grants_channel_scope_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whitelist_grants
    ADD CONSTRAINT whitelist_grants_channel_scope_fk FOREIGN KEY (platform, channel_config_id, owner_user_id) REFERENCES public.notification_channels(platform, channel_config_id, owner_user_id) ON UPDATE CASCADE;


--
-- Name: whitelist_grants whitelist_grants_owner_user_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whitelist_grants
    ADD CONSTRAINT whitelist_grants_owner_user_fk FOREIGN KEY (owner_user_id) REFERENCES public.app_users(id);


--
-- PostgreSQL database dump complete
--



-- Seed latest migration ledger marker so incremental runners treat schema 0000..0090 as already applied.
INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ('1b64ead34c5efd894927333f8c7961acfe83ec87d640f502f70d8b2391fd4911', 1796379552752);
COMMIT;

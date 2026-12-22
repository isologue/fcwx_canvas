-- fcwx fresh-install schema.
-- This is the canonical schema snapshot for a brand-new database; no legacy data migrations are required.

--
-- PostgreSQL database dump
--


-- Dumped from database version 16.14
-- Dumped by pg_dump version 16.14

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

-- *not* creating schema, since initdb creates it


--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS '';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: ai_call_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_call_logs (
    id text NOT NULL,
    user_id text NOT NULL,
    kind text NOT NULL,
    model text DEFAULT ''::text NOT NULL,
    api_path text DEFAULT ''::text NOT NULL,
    status text NOT NULL,
    reason text DEFAULT ''::text NOT NULL,
    request_params jsonb,
    response_result jsonb,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    duration_seconds double precision,
    upstream_duration_seconds double precision,
    local_processing_duration_seconds double precision,
    CONSTRAINT ai_call_logs_kind_check CHECK ((kind = ANY (ARRAY['image'::text, 'video'::text, 'audio'::text, 'text'::text, 'other'::text]))),
    CONSTRAINT ai_call_logs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text])))
);


--
-- Name: app_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_users (
    id text NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    avatar_url text DEFAULT ''::text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    credit_balance bigint DEFAULT 0 NOT NULL,
    CONSTRAINT app_users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'user'::text])))
);


--
-- Name: channel_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_credentials (
    id text NOT NULL,
    channel_id text NOT NULL,
    name text NOT NULL,
    api_key_cipher text DEFAULT ''::text NOT NULL,
    api_format text DEFAULT 'openai'::text NOT NULL,
    api_format_mode text DEFAULT 'auto'::text NOT NULL,
    image_response_format text DEFAULT 'url'::text NOT NULL,
    reference_image_request_format text DEFAULT 'url'::text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: channel_models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_models (
    id text NOT NULL,
    model_name text NOT NULL,
    display_name text DEFAULT ''::text NOT NULL,
    capability text DEFAULT 'text'::text NOT NULL,
    credit_cost bigint DEFAULT 0 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    script text DEFAULT ''::text NOT NULL,
    capabilities jsonb DEFAULT '[]'::jsonb NOT NULL,
    credential_id text NOT NULL,
    relay_group text DEFAULT ''::text NOT NULL
);


--
-- Name: channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channels (
    id text NOT NULL,
    name text NOT NULL,
    base_url text DEFAULT ''::text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: credit_reservations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credit_reservations (
    id text NOT NULL,
    user_id text NOT NULL,
    amount bigint NOT NULL,
    status text NOT NULL,
    reason text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT credit_reservations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'settled'::text, 'refunded'::text, 'expired'::text])))
);


--
-- Name: credit_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credit_transactions (
    id text NOT NULL,
    user_id text NOT NULL,
    amount bigint NOT NULL,
    type text NOT NULL,
    reason text DEFAULT ''::text NOT NULL,
    balance_after bigint DEFAULT 0 NOT NULL,
    operator_user_id text,
    created_at timestamp with time zone DEFAULT now(),
    model_id text,
    request_id text,
    refunded boolean DEFAULT false NOT NULL,
    settled_success boolean DEFAULT false NOT NULL,
    upstream_task_id text,
    upstream_poll_url text,
    upstream_poll_path text,
    upstream_model text,
    CONSTRAINT credit_transactions_type_check CHECK ((type = ANY (ARRAY['consume'::text, 'refund'::text, 'admin_adjust'::text, 'redeem'::text])))
);


--
-- Name: prompt_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.prompt_resources (
    id text NOT NULL,
    source_id text NOT NULL,
    source_name text DEFAULT ''::text NOT NULL,
    prompt_id text NOT NULL,
    identity_key text NOT NULL,
    kind text NOT NULL,
    image_role text DEFAULT ''::text NOT NULL,
    image_index integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    source_url text DEFAULT ''::text NOT NULL,
    data_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    mime_type text DEFAULT ''::text NOT NULL,
    bytes bigint DEFAULT 0 NOT NULL,
    content bytea,
    content_hash text DEFAULT ''::text NOT NULL,
    last_seen_at timestamp with time zone,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT prompt_resources_kind_check CHECK ((kind = ANY (ARRAY['prompt'::text, 'image'::text]))),
    CONSTRAINT prompt_resources_status_check CHECK ((status = ANY (ARRAY['active'::text, 'upstream_missing'::text, 'admin_deleted'::text])))
);


--
-- Name: redeem_codes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.redeem_codes (
    id text NOT NULL,
    code text NOT NULL,
    credits bigint NOT NULL,
    status text DEFAULT 'unused'::text NOT NULL,
    batch_id text DEFAULT ''::text NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    created_by text,
    used_by text,
    used_at timestamp with time zone,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: resource_retention_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.resource_retention_settings (
    id boolean DEFAULT true NOT NULL,
    image_days integer DEFAULT 0 NOT NULL,
    video_days integer DEFAULT 0 NOT NULL,
    audio_days integer DEFAULT 0 NOT NULL,
    text_days integer DEFAULT 0 NOT NULL,
    last_run_at timestamp with time zone,
    last_result_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    backfilled_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT resource_retention_settings_id_check CHECK (id)
);


--
-- Name: shared_configs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.shared_configs (
    config_key text NOT NULL,
    config_json jsonb NOT NULL,
    webdav_json jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: showcase_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.showcase_items (
    id text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    image_url text DEFAULT ''::text NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    media_type text DEFAULT ''::text NOT NULL
);


--
-- Name: user_asset_data; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_asset_data (
    user_id text NOT NULL,
    data_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_canvas_data; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_canvas_data (
    user_id text NOT NULL,
    data_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_canvas_projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_canvas_projects (
    user_id text NOT NULL,
    project_id text NOT NULL,
    title text NOT NULL,
    node_count integer DEFAULT 0 NOT NULL,
    connection_count integer DEFAULT 0 NOT NULL,
    data_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_configs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_configs (
    user_id text NOT NULL,
    config_json jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    webdav_json jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: user_file_generation_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_file_generation_logs (
    user_id text NOT NULL,
    log_id text NOT NULL,
    data_json jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_files (
    user_id text NOT NULL,
    storage_key text NOT NULL,
    mime_type text NOT NULL,
    bytes bigint DEFAULT 0 NOT NULL,
    content bytea NOT NULL,
    job_id text DEFAULT '' NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_generation_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_generation_logs (
    user_id text NOT NULL,
    kind text NOT NULL,
    data_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_generation_logs_kind_check CHECK ((kind = ANY (ARRAY['image'::text, 'video'::text])))
);


--
-- Name: user_model_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_model_candidates (
    id text NOT NULL,
    user_model_id text NOT NULL,
    channel_model_id text NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone
);


--
-- Name: user_model_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_model_groups (
    id text NOT NULL,
    name text NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: user_models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_models (
    id text NOT NULL,
    group_id text NOT NULL,
    name text NOT NULL,
    capabilities jsonb DEFAULT '[]'::jsonb NOT NULL,
    credit_cost bigint DEFAULT 0 NOT NULL,
    sort_order bigint DEFAULT 0 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
        billing_mode text DEFAULT 'per_call'::text NOT NULL,
        price_tiers jsonb DEFAULT '{}'::jsonb NOT NULL,
        default_quality text DEFAULT ''::text NOT NULL,
        mj_fast_multiplier_bps bigint DEFAULT 20000 NOT NULL
);


--
-- Name: user_relay_bindings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_relay_bindings (
    id text NOT NULL,
    user_id text NOT NULL,
    base_url text DEFAULT ''::text NOT NULL,
    access_token_cipher text DEFAULT ''::text NOT NULL,
    relay_user_id bigint DEFAULT 0 NOT NULL,
    relay_username text DEFAULT ''::text NOT NULL,
    relay_display_name text DEFAULT ''::text NOT NULL,
    relay_group text DEFAULT ''::text NOT NULL,
    groups_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    quota bigint DEFAULT 0 NOT NULL,
    used_quota bigint DEFAULT 0 NOT NULL,
    quota_per_unit bigint DEFAULT 500000 NOT NULL,
    quota_display_type text DEFAULT 'USD'::text NOT NULL,
    last_group text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    synced_at timestamp with time zone,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: user_relay_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_relay_keys (
    id text NOT NULL,
    binding_id text NOT NULL,
    group_name text DEFAULT ''::text NOT NULL,
    relay_token_id bigint DEFAULT 0 NOT NULL,
    api_key_cipher text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: user_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_resources (
    user_id text NOT NULL,
    resource_id text NOT NULL,
    kind text NOT NULL,
    storage_key text,
    title text DEFAULT ''::text NOT NULL,
    text_content text DEFAULT ''::text NOT NULL,
    mime_type text DEFAULT ''::text NOT NULL,
    bytes bigint DEFAULT 0 NOT NULL,
    source text DEFAULT ''::text NOT NULL,
    metadata_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_saved boolean DEFAULT false NOT NULL,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_resources_kind_check CHECK ((kind = ANY (ARRAY['image'::text, 'video'::text, 'audio'::text, 'text'::text])))
);


--
-- Name: video_download_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_download_settings (
    id boolean DEFAULT true NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    allowed_hosts jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT video_download_settings_id_check CHECK (id)
);


--
-- Name: ai_call_logs ai_call_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_call_logs
    ADD CONSTRAINT ai_call_logs_pkey PRIMARY KEY (id);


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
-- Name: channel_credentials channel_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_credentials
    ADD CONSTRAINT channel_credentials_pkey PRIMARY KEY (id);


--
-- Name: channel_models channel_models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_models
    ADD CONSTRAINT channel_models_pkey PRIMARY KEY (id);


--
-- Name: channels channels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channels
    ADD CONSTRAINT channels_pkey PRIMARY KEY (id);


--
-- Name: credit_reservations credit_reservations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_reservations
    ADD CONSTRAINT credit_reservations_pkey PRIMARY KEY (id);


--
-- Name: credit_transactions credit_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions
    ADD CONSTRAINT credit_transactions_pkey PRIMARY KEY (id);


--
-- Name: prompt_resources prompt_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.prompt_resources
    ADD CONSTRAINT prompt_resources_pkey PRIMARY KEY (id);


--
-- Name: prompt_resources prompt_resources_source_id_identity_key_kind_image_role_ima_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.prompt_resources
    ADD CONSTRAINT prompt_resources_source_id_identity_key_kind_image_role_ima_key UNIQUE (source_id, identity_key, kind, image_role, image_index);


--
-- Name: redeem_codes redeem_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redeem_codes
    ADD CONSTRAINT redeem_codes_pkey PRIMARY KEY (id);


--
-- Name: resource_retention_settings resource_retention_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resource_retention_settings
    ADD CONSTRAINT resource_retention_settings_pkey PRIMARY KEY (id);


--
-- Name: shared_configs shared_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shared_configs
    ADD CONSTRAINT shared_configs_pkey PRIMARY KEY (config_key);


--
-- Name: showcase_items showcase_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.showcase_items
    ADD CONSTRAINT showcase_items_pkey PRIMARY KEY (id);


--
-- Name: user_asset_data user_asset_data_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_asset_data
    ADD CONSTRAINT user_asset_data_pkey PRIMARY KEY (user_id);


--
-- Name: user_canvas_data user_canvas_data_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_canvas_data
    ADD CONSTRAINT user_canvas_data_pkey PRIMARY KEY (user_id);


--
-- Name: user_canvas_projects user_canvas_projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_canvas_projects
    ADD CONSTRAINT user_canvas_projects_pkey PRIMARY KEY (user_id, project_id);


--
-- Name: user_configs user_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_configs
    ADD CONSTRAINT user_configs_pkey PRIMARY KEY (user_id);


--
-- Name: user_file_generation_logs user_file_generation_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_file_generation_logs
    ADD CONSTRAINT user_file_generation_logs_pkey PRIMARY KEY (user_id, log_id);


--
-- Name: user_files user_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_files
    ADD CONSTRAINT user_files_pkey PRIMARY KEY (user_id, storage_key);


--
-- Name: user_generation_logs user_generation_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_generation_logs
    ADD CONSTRAINT user_generation_logs_pkey PRIMARY KEY (user_id, kind);


--
-- Name: user_model_candidates user_model_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_model_candidates
    ADD CONSTRAINT user_model_candidates_pkey PRIMARY KEY (id);


--
-- Name: user_model_groups user_model_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_model_groups
    ADD CONSTRAINT user_model_groups_pkey PRIMARY KEY (id);


--
-- Name: user_models user_models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_models
    ADD CONSTRAINT user_models_pkey PRIMARY KEY (id);


--
-- Name: user_relay_bindings user_relay_bindings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_relay_bindings
    ADD CONSTRAINT user_relay_bindings_pkey PRIMARY KEY (id);


--
-- Name: user_relay_keys user_relay_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_relay_keys
    ADD CONSTRAINT user_relay_keys_pkey PRIMARY KEY (id);


--
-- Name: user_resources user_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_resources
    ADD CONSTRAINT user_resources_pkey PRIMARY KEY (user_id, resource_id);


--
-- Name: user_resources user_resources_user_id_storage_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_resources
    ADD CONSTRAINT user_resources_user_id_storage_key_key UNIQUE (user_id, storage_key);


--
-- Name: video_download_settings video_download_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_download_settings
    ADD CONSTRAINT video_download_settings_pkey PRIMARY KEY (id);


--
-- Name: ai_call_logs_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_call_logs_created_idx ON public.ai_call_logs USING btree (created_at DESC);


--
-- Name: ai_call_logs_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_call_logs_user_idx ON public.ai_call_logs USING btree (user_id);


--
-- Name: credit_reservations_status_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX credit_reservations_status_expires_idx ON public.credit_reservations USING btree (status, expires_at);


--
-- Name: credit_reservations_user_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX credit_reservations_user_status_idx ON public.credit_reservations USING btree (user_id, status);


--
-- Name: idx_channel_credentials_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_channel_credentials_channel_id ON public.channel_credentials USING btree (channel_id);


--
-- Name: idx_channel_models_credential_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_channel_models_credential_id ON public.channel_models USING btree (credential_id);


--
-- Name: idx_credit_transactions_request_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_credit_transactions_request_id ON public.credit_transactions USING btree (request_id);


--
-- Name: idx_credit_transactions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_credit_transactions_user_id ON public.credit_transactions USING btree (user_id);


--
-- Name: idx_prompt_resources_source_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_prompt_resources_source_status ON public.prompt_resources USING btree (source_id, status, kind);


--
-- Name: idx_prompt_resources_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_prompt_resources_updated ON public.prompt_resources USING btree (updated_at DESC);


--
-- Name: idx_redeem_codes_batch_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_redeem_codes_batch_id ON public.redeem_codes USING btree (batch_id);


--
-- Name: idx_redeem_codes_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_redeem_codes_code ON public.redeem_codes USING btree (code);


--
-- Name: idx_user_canvas_projects_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_canvas_projects_updated ON public.user_canvas_projects USING btree (user_id, updated_at DESC);


--
-- Name: idx_user_file_generation_logs_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_file_generation_logs_updated ON public.user_file_generation_logs USING btree (user_id, updated_at DESC);


--
-- Name: idx_user_model_candidates_channel_model_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_model_candidates_channel_model_id ON public.user_model_candidates USING btree (channel_model_id);


--
-- Name: idx_user_model_candidates_user_model_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_model_candidates_user_model_id ON public.user_model_candidates USING btree (user_model_id);


--
-- Name: idx_user_models_group_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_models_group_id ON public.user_models USING btree (group_id);


--
-- Name: idx_user_relay_bindings_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_user_relay_bindings_user_id ON public.user_relay_bindings USING btree (user_id);


--
-- Name: idx_user_relay_keys_binding_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_relay_keys_binding_id ON public.user_relay_keys USING btree (binding_id);


--
-- Name: idx_user_resources_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_resources_created ON public.user_resources USING btree (created_at DESC);


--
-- Name: idx_user_resources_kind_saved; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_resources_kind_saved ON public.user_resources USING btree (kind, is_saved, created_at DESC);


--
-- Name: uidx_relay_key_group; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uidx_relay_key_group ON public.user_relay_keys USING btree (binding_id, group_name);


--
-- Name: ai_call_logs ai_call_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_call_logs
    ADD CONSTRAINT ai_call_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: credit_reservations credit_reservations_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_reservations
    ADD CONSTRAINT credit_reservations_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: credit_transactions credit_transactions_operator_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions
    ADD CONSTRAINT credit_transactions_operator_user_id_fkey FOREIGN KEY (operator_user_id) REFERENCES public.app_users(id) ON DELETE SET NULL;


--
-- Name: credit_transactions credit_transactions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions
    ADD CONSTRAINT credit_transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_asset_data user_asset_data_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_asset_data
    ADD CONSTRAINT user_asset_data_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_canvas_data user_canvas_data_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_canvas_data
    ADD CONSTRAINT user_canvas_data_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_canvas_projects user_canvas_projects_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_canvas_projects
    ADD CONSTRAINT user_canvas_projects_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_file_generation_logs user_file_generation_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_file_generation_logs
    ADD CONSTRAINT user_file_generation_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_files user_files_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_files
    ADD CONSTRAINT user_files_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_generation_logs user_generation_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_generation_logs
    ADD CONSTRAINT user_generation_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- Name: user_resources user_resources_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_resources
    ADD CONSTRAINT user_resources_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_users(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--

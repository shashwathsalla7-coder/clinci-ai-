-- =====================================================================
-- Clinic WhatsApp Automation — schema
-- Database : whatsapp_automation   (separate from n8n's own database)
-- Schema   : wa
-- Target   : PostgreSQL 16+  (tested on 17)
-- Idempotent: safe to re-run; uses IF NOT EXISTS everywhere.
-- =====================================================================
BEGIN;

CREATE SCHEMA IF NOT EXISTS wa;

CREATE TABLE IF NOT EXISTS wa.schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- updated_at helper
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.tg_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- =====================================================================
-- 1. clinic_config
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.clinic_config (
  clinic_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_slug          text        NOT NULL UNIQUE CHECK (clinic_slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),  -- stable tenant key, e.g. 'sunrise-clinic'
  clinic_name          text        NOT NULL CHECK (length(clinic_name) BETWEEN 1 AND 60),
  contact_email        text        CHECK (contact_email IS NULL OR contact_email = lower(contact_email)),
  clinic_phone_display text,                     -- shown inside messages, e.g. "+91 80 1234 5678"
  timezone             text        NOT NULL DEFAULT 'Asia/Kolkata',
  default_country_code text        NOT NULL DEFAULT '91' CHECK (default_country_code ~ '^[1-9][0-9]{0,3}$'),
  active               boolean     NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- =====================================================================
-- 2. doctors
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.doctors (
  doctor_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id            bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  doctor_key           text        NOT NULL CHECK (doctor_key ~ '^[a-z0-9_]{1,40}$'),   -- 'ravi', 'ram'
  display_name         text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 60),
  calcom_event_type_id bigint      UNIQUE,       -- globally unique in Cal.com, so it also identifies the clinic
  active               boolean     NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, doctor_key)
);

-- =====================================================================
-- 3. patients
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.patients (
  patient_id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id            bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  full_name            text        NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  phone_e164           text        CHECK (phone_e164 ~ '^[1-9][0-9]{7,14}$'),  -- digits only, no '+'
  email                text        CHECK (email IS NULL OR email = lower(email)),
  whatsapp_opted_out   boolean     NOT NULL DEFAULT false,
  opted_out_at         timestamptz,
  last_inbound_at      timestamptz,             -- drives the 24h customer-service window
  is_test              boolean     NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS patients_phone_uq ON wa.patients (clinic_id, phone_e164) WHERE phone_e164 IS NOT NULL;
CREATE INDEX IF NOT EXISTS patients_email_idx ON wa.patients (clinic_id, email);

-- =====================================================================
-- 4. appointments   (one row per Cal.com booking UID)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.appointments (
  appointment_id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id                   bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_id                  bigint      NOT NULL REFERENCES wa.patients(patient_id),
  doctor_id                   bigint      NOT NULL REFERENCES wa.doctors(doctor_id),
  booking_id                  text        NOT NULL UNIQUE,          -- Cal.com booking uid
  calcom_numeric_id           bigint,
  source                      text        NOT NULL DEFAULT 'calcom' CHECK (source IN ('calcom','test','manual')),
  appointment_start           timestamptz NOT NULL,
  appointment_end             timestamptz NOT NULL,
  appointment_timezone        text        NOT NULL DEFAULT 'Asia/Kolkata',
  status                      text        NOT NULL CHECK (status IN ('pending','confirmed','cancelled','rescheduled','completed','no_show','rejected')),
  schedule_version            integer     NOT NULL DEFAULT 1 CHECK (schedule_version >= 1),
  rescheduled_from_booking_id text,
  rescheduled_to_booking_id   text,
  confirmation_notified       boolean     NOT NULL DEFAULT false,   -- patient has been told this booking exists
  patient_confirmed_at        timestamptz,                          -- patient replied "confirm"
  source_updated_at           timestamptz,                          -- newest Cal.com state we applied (out-of-order guard)
  completed_at                timestamptz,
  completed_by                text,
  is_test                     boolean     NOT NULL DEFAULT false,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CHECK (appointment_end > appointment_start)
);
CREATE INDEX IF NOT EXISTS appointments_status_start_idx ON wa.appointments (status, appointment_start);
CREATE INDEX IF NOT EXISTS appointments_patient_idx      ON wa.appointments (patient_id, appointment_start DESC);
CREATE INDEX IF NOT EXISTS appointments_doctor_idx       ON wa.appointments (doctor_id, appointment_start);
CREATE INDEX IF NOT EXISTS appointments_from_idx         ON wa.appointments (rescheduled_from_booking_id) WHERE rescheduled_from_booking_id IS NOT NULL;

-- =====================================================================
-- 6. whatsapp_accounts   (no secrets — tokens live in n8n credentials)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.whatsapp_accounts (
  account_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id             bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  environment           text        NOT NULL CHECK (environment IN ('TEST_API','LIVE')),
  waba_id               text        NOT NULL CHECK (waba_id ~ '^[0-9]{5,25}$'),
  phone_number_id       text        NOT NULL CHECK (phone_number_id ~ '^[0-9]{5,25}$'),
  display_phone_number  text,
  graph_api_version     text        NOT NULL DEFAULT 'v27.0' CHECK (graph_api_version ~ '^v[0-9]{2}\.[0-9]$'),
  n8n_credential_name   text        NOT NULL,    -- documentation only; nodes reference the credential directly
  enabled               boolean     NOT NULL DEFAULT false,
  live_authorized_by    text,
  live_authorized_at    timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, environment),
  UNIQUE (phone_number_id),          -- one WhatsApp number belongs to exactly one clinic (inbound routing)
  CHECK (environment <> 'LIVE' OR enabled = false OR live_authorized_at IS NOT NULL)
);

-- =====================================================================
-- 7. whatsapp_templates
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.whatsapp_templates (
  template_id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id         bigint      NOT NULL REFERENCES wa.whatsapp_accounts(account_id),
  message_type       text        NOT NULL,     -- appointment_confirmation, appointment_reminder_24h, ...
  template_name      text        NOT NULL CHECK (template_name ~ '^[a-z0-9_]+$' AND length(template_name) <= 512),
  language           text        NOT NULL,     -- Meta locale code, e.g. 'en' or 'en_US'
  category           text        NOT NULL CHECK (category IN ('UTILITY','MARKETING','AUTHENTICATION')),
  body_text          text,
  variable_names     text[]      NOT NULL DEFAULT '{}',   -- ORDER = {{1}}, {{2}}, ...
  variable_examples  text[]      NOT NULL DEFAULT '{}',
  meta_template_id   text,
  approval_status    text        NOT NULL DEFAULT 'DRAFT'
                     CHECK (approval_status IN ('DRAFT','PENDING','APPROVED','REJECTED','PAUSED','DISABLED','IN_APPEAL','PENDING_DELETION','DELETED','LIMIT_EXCEEDED')),
  rejection_reason   text,
  last_synced_at     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, template_name, language),
  CHECK (cardinality(variable_examples) = 0 OR cardinality(variable_examples) = cardinality(variable_names))
);
CREATE INDEX IF NOT EXISTS whatsapp_templates_type_idx ON wa.whatsapp_templates (account_id, message_type);

-- =====================================================================
-- 5. reminder_jobs   (also carries post-visit follow-up and feedback jobs)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.reminder_jobs (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  appointment_id     bigint      NOT NULL REFERENCES wa.appointments(appointment_id),
  reminder_type      text        NOT NULL CHECK (reminder_type IN ('reminder_24h','reminder_2h','post_visit_followup','feedback_request',
                                                                   'followup_reminder','followup_last_call','late_notice')),
  scheduled_at       timestamptz NOT NULL,
  next_attempt_at    timestamptz NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','claimed','sent','dry_run','skipped','cancelled','uncertain','dead')),
  schedule_version   integer     NOT NULL,
  attempt_count      integer     NOT NULL DEFAULT 0,
  max_attempts       integer     NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  claimed_by         text,
  claimed_at         timestamptz,
  lease_expires_at   timestamptz,
  last_error         text,
  last_error_code    text,
  skip_reason        text,
  message_log_id     bigint,
  idempotency_key    text GENERATED ALWAYS AS ('job:' || appointment_id::text || ':' || reminder_type || ':v' || schedule_version::text) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (appointment_id, reminder_type, schedule_version)
);
CREATE UNIQUE INDEX IF NOT EXISTS reminder_jobs_idem_uq  ON wa.reminder_jobs (idempotency_key);
CREATE INDEX IF NOT EXISTS reminder_jobs_due_idx         ON wa.reminder_jobs (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS reminder_jobs_lease_idx       ON wa.reminder_jobs (lease_expires_at)  WHERE status = 'claimed';
CREATE INDEX IF NOT EXISTS reminder_jobs_appt_idx        ON wa.reminder_jobs (appointment_id, status);

-- =====================================================================
-- 8. whatsapp_message_logs   (no message bodies, no medical data)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.whatsapp_message_logs (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id            bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  appointment_id       bigint      REFERENCES wa.appointments(appointment_id),
  reminder_job_id      bigint      REFERENCES wa.reminder_jobs(id),
  patient_id           bigint      REFERENCES wa.patients(patient_id),
  patient_phone        text,       -- digits; masked by retention job after N days
  message_type         text        NOT NULL,
  message_kind         text        NOT NULL DEFAULT 'template' CHECK (message_kind IN ('template','text')),
  template_name        text,
  template_language    text,
  environment          text        NOT NULL CHECK (environment IN ('DRY_RUN','TEST_API','LIVE')),
  account_id           bigint      REFERENCES wa.whatsapp_accounts(account_id),
  idempotency_key      text        NOT NULL,
  whatsapp_message_id  text        UNIQUE,
  message_status       text        NOT NULL
                       CHECK (message_status IN ('sending','accepted','sent','delivered','read','failed','dry_run','blocked','uncertain')),
  status_rank          smallint    NOT NULL DEFAULT 0,
  attempt_count        integer     NOT NULL DEFAULT 1,
  http_status          integer,
  error_code           text,
  error_class          text,
  is_retryable         boolean,
  failure_reason       text,       -- sanitized, never contains patient data
  request_started_at   timestamptz,
  accepted_at          timestamptz,
  sent_at              timestamptz,
  delivered_at         timestamptz,
  read_at              timestamptz,
  failed_at            timestamptz,
  pricing_category     text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key, environment)
);
CREATE INDEX IF NOT EXISTS msg_logs_status_idx ON wa.whatsapp_message_logs (message_status, request_started_at);
CREATE INDEX IF NOT EXISTS msg_logs_appt_idx   ON wa.whatsapp_message_logs (appointment_id);
CREATE INDEX IF NOT EXISTS msg_logs_phone_idx  ON wa.whatsapp_message_logs (patient_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS msg_logs_clinic_idx ON wa.whatsapp_message_logs (clinic_id, created_at DESC);

ALTER TABLE wa.reminder_jobs DROP CONSTRAINT IF EXISTS reminder_jobs_message_log_fk;
ALTER TABLE wa.reminder_jobs ADD CONSTRAINT reminder_jobs_message_log_fk
  FOREIGN KEY (message_log_id) REFERENCES wa.whatsapp_message_logs(id);

-- =====================================================================
-- 9. webhook_events  (+ short-lived payload store)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.webhook_events (
  event_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source              text        NOT NULL CHECK (source IN ('calcom','meta','staff','test','omnidimension')),
  event_type          text        NOT NULL,
  dedupe_key          text        NOT NULL,
  external_id         text,                       -- booking uid / wamid
  payload_sha256      text,
  payload_reference   text,                       -- 'webhook_payloads:<event_id>' or 'none'
  processing_status   text        NOT NULL DEFAULT 'received'
                      CHECK (processing_status IN ('received','processing','processed','ignored','failed')),
  duplicate_count     integer     NOT NULL DEFAULT 0,
  attempts            integer     NOT NULL DEFAULT 0,
  last_error          text,
  n8n_execution_id    text,
  received_at         timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  UNIQUE (source, dedupe_key)
);
CREATE INDEX IF NOT EXISTS webhook_events_status_idx ON wa.webhook_events (processing_status, received_at);
CREATE INDEX IF NOT EXISTS webhook_events_ext_idx    ON wa.webhook_events (source, external_id);

CREATE TABLE IF NOT EXISTS wa.webhook_payloads (
  event_id    bigint PRIMARY KEY REFERENCES wa.webhook_events(event_id) ON DELETE CASCADE,
  payload     jsonb       NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- =====================================================================
-- 10. patient_consents  (append-only history; latest row wins)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.patient_consents (
  consent_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  patient_id    bigint      NOT NULL REFERENCES wa.patients(patient_id),
  channel       text        NOT NULL DEFAULT 'whatsapp' CHECK (channel = 'whatsapp'),
  purpose       text        NOT NULL CHECK (purpose IN ('appointment_updates','feedback','followup')),
  status        text        NOT NULL CHECK (status IN ('granted','revoked')),
  source        text        NOT NULL CHECK (source IN ('calcom_booking_field','omnidimension','staff','inbound_message','test','import')),
  evidence      text,       -- non-medical note, e.g. 'Booking form checkbox'
  recorded_by   text,
  recorded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS patient_consents_latest_idx ON wa.patient_consents (patient_id, purpose, recorded_at DESC, consent_id DESC);

-- =====================================================================
-- 11. failed_jobs
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.failed_jobs (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id         bigint      REFERENCES wa.clinic_config(clinic_id),   -- NULL = platform-level failure
  workflow_name     text,
  workflow_id       text,
  node_name         text,
  execution_id      text,
  error_class       text        NOT NULL CHECK (error_class IN ('validation','authentication','authorization','template','rate_limit','network',
                                                               'database','webhook','configuration','uncertain_delivery','delivery_failed','policy','unknown')),
  error_code        text,
  error_message     text,       -- sanitized + truncated
  is_retryable      boolean     NOT NULL DEFAULT false,
  context           jsonb       NOT NULL DEFAULT '{}'::jsonb,   -- ids only
  reminder_job_id   bigint      REFERENCES wa.reminder_jobs(id),
  message_log_id    bigint      REFERENCES wa.whatsapp_message_logs(id),
  webhook_event_id  bigint      REFERENCES wa.webhook_events(event_id),
  status            text        NOT NULL DEFAULT 'open' CHECK (status IN ('open','replay_requested','replayed','resolved','ignored')),
  replay_count      integer     NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at       timestamptz,
  resolved_by       text
);
CREATE INDEX IF NOT EXISTS failed_jobs_open_idx ON wa.failed_jobs (status, created_at) WHERE status IN ('open','replay_requested');

-- =====================================================================
-- 12. settings: platform defaults + per-clinic overrides
--     wa.setting(key, clinic) = clinic override, else platform default.
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.platform_settings (
  setting_key    text        PRIMARY KEY,
  setting_value  jsonb       NOT NULL,
  description    text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text
);

CREATE TABLE IF NOT EXISTS wa.automation_settings (
  clinic_id      bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  setting_key    text        NOT NULL,
  setting_value  jsonb       NOT NULL,
  description    text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text,
  PRIMARY KEY (clinic_id, setting_key)
);

-- =====================================================================
-- 13. audit_logs
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.audit_logs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id    bigint      REFERENCES wa.clinic_config(clinic_id),
  actor        text        NOT NULL,
  action       text        NOT NULL,
  entity_type  text,
  entity_id    text,
  details      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON wa.audit_logs (created_at);
CREATE INDEX IF NOT EXISTS audit_logs_entity_idx  ON wa.audit_logs (entity_type, entity_id);

-- =====================================================================
-- Supporting tables (beyond the 13 core tables)
-- =====================================================================
CREATE TABLE IF NOT EXISTS wa.inbound_messages (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id            bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  whatsapp_message_id  text        NOT NULL UNIQUE,
  from_phone           text        NOT NULL,
  patient_id           bigint      REFERENCES wa.patients(patient_id),
  message_type         text        NOT NULL,
  text_body            text,       -- may contain patient-written health info; purged by retention
  button_payload       text,
  classification       text        NOT NULL,
  reply_key            text,
  escalation_id        bigint,
  received_at          timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_messages_phone_idx ON wa.inbound_messages (clinic_id, from_phone, received_at DESC);

CREATE TABLE IF NOT EXISTS wa.staff_escalations (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id          bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_id         bigint      REFERENCES wa.patients(patient_id),
  appointment_id     bigint      REFERENCES wa.appointments(appointment_id),
  inbound_message_id bigint      REFERENCES wa.inbound_messages(id),
  reason             text        NOT NULL,
  status             text        NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  assigned_to        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz
);
CREATE INDEX IF NOT EXISTS staff_escalations_open_idx ON wa.staff_escalations (status, created_at) WHERE status <> 'resolved';
-- 2026-11-23: when reception was told on WhatsApp (WA-23). NULL = not told yet.
ALTER TABLE wa.staff_escalations ADD COLUMN IF NOT EXISTS staff_notified_at timestamptz;

CREATE TABLE IF NOT EXISTS wa.admin_alerts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id   bigint      REFERENCES wa.clinic_config(clinic_id),
  severity    text        NOT NULL CHECK (severity IN ('info','warning','critical')),
  alert_type  text        NOT NULL,
  message     text        NOT NULL,   -- no patient data
  context     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key  text,
  status      text        NOT NULL DEFAULT 'new' CHECK (status IN ('new','notified','acknowledged')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS admin_alerts_dedupe_uq ON wa.admin_alerts (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'new';

-- PLATFORM secrets (one set for the whole SaaS): webhook signature checks + the
-- platform admin API. Inserted by the operator with psql, never through chat or
-- workflow JSON. wa_app (n8n) cannot read this table; only SECURITY DEFINER functions can.
CREATE TABLE IF NOT EXISTS wa.app_secrets (
  secret_name   text PRIMARY KEY CHECK (secret_name IN ('calcom_webhook_secret','meta_app_secret','meta_webhook_verify_token','platform_admin_token','omnidim_api_key')),
  secret_value  text        NOT NULL CHECK (length(secret_value) >= 16),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- PER-CLINIC secrets. The staff API token is stored only as a SHA-256 hash (shown once
-- when created). calcom_api_key is needed in clear to call Cal.com. wa_app cannot read this table.
CREATE TABLE IF NOT EXISTS wa.clinic_secrets (
  clinic_id     bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  secret_name   text        NOT NULL CHECK (secret_name IN ('calcom_api_key','staff_api_token_sha256','desk_api_token_sha256')),
  secret_value  text        NOT NULL CHECK (length(secret_value) >= 16),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clinic_id, secret_name)
);
CREATE UNIQUE INDEX IF NOT EXISTS clinic_secrets_staff_uq ON wa.clinic_secrets (secret_value) WHERE secret_name = 'staff_api_token_sha256';
-- 2026-11-24: the front-desk dashboard token (doctor away). Existing databases get the wider check here.
ALTER TABLE wa.clinic_secrets DROP CONSTRAINT IF EXISTS clinic_secrets_secret_name_check;
ALTER TABLE wa.clinic_secrets ADD CONSTRAINT clinic_secrets_secret_name_check CHECK (secret_name IN ('calcom_api_key','staff_api_token_sha256','desk_api_token_sha256'));

-- 2026-11-24: DPDP data requests. A patient sends "MY DATA" / "DELETE MY DATA" (or staff record one): the clinic must
-- answer in time. open → done | rejected (with a note). Erasure anonymises the patient (fn_patient_erase).
CREATE TABLE IF NOT EXISTS wa.data_requests (
  id                  bigserial   PRIMARY KEY,
  clinic_id           bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_id          bigint      REFERENCES wa.patients(patient_id),
  phone_e164          text,
  kind                text        NOT NULL CHECK (kind IN ('access','erasure','correction','withdraw_consent','grievance')),
  status              text        NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','rejected')),
  source              text        NOT NULL DEFAULT 'whatsapp' CHECK (source IN ('whatsapp','phone','in_person','email')),
  inbound_message_id  bigint      REFERENCES wa.inbound_messages(id),
  note                text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  due_at              timestamptz NOT NULL DEFAULT now() + interval '7 days',
  closed_at           timestamptz,
  closed_by           text
);
CREATE INDEX IF NOT EXISTS data_requests_open_idx ON wa.data_requests (clinic_id, status, due_at);

-- 2026-11-25: AI phone receptionist calls (OmniDimension post-call webhook WA-27, or the call-log sync).
CREATE TABLE IF NOT EXISTS wa.voice_calls (
  call_id          bigint      PRIMARY KEY,                 -- OmniDimension call id
  clinic_id        bigint      REFERENCES wa.clinic_config(clinic_id),
  agent_id         bigint,
  direction        text,
  caller_phone     text,                                    -- the patient's number (not the clinic's own line)
  patient_id       bigint      REFERENCES wa.patients(patient_id),
  started_at       timestamptz,
  duration_s       integer,
  status           text,                                    -- completed, no-answer, busy, failed, ...
  hangup_source    text,
  sentiment        text,                                    -- Positive / Neutral / Negative
  summary          text,
  transcript       text,                                    -- purged after retention_days.voice_transcript
  outcome          text,                                    -- booked, cancelled, rescheduled, enquiry, transferred, emergency, none
  doctor_key       text,
  extracted        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  tools            jsonb       NOT NULL DEFAULT '[]'::jsonb,
  cost_usd         numeric(10,4),
  transferred      boolean     NOT NULL DEFAULT false,
  low_interaction  boolean     NOT NULL DEFAULT false,
  received_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_calls_clinic_time_idx ON wa.voice_calls (clinic_id, started_at DESC);
ALTER TABLE wa.voice_calls ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false;   -- true = fetched from OmniDimension's API
-- 2026-11-25: the OmniDimension API key (call sync + wallet). Existing databases get the wider check here.
ALTER TABLE wa.app_secrets DROP CONSTRAINT IF EXISTS app_secrets_secret_name_check;
ALTER TABLE wa.app_secrets ADD CONSTRAINT app_secrets_secret_name_check CHECK (secret_name IN ('calcom_webhook_secret','meta_app_secret','meta_webhook_verify_token','platform_admin_token','omnidim_api_key'));

-- Platform template catalog. Copied into wa.whatsapp_templates for every WhatsApp
-- number a clinic connects (Meta approves templates per WhatsApp Business Account).
CREATE TABLE IF NOT EXISTS wa.template_catalog (
  message_type       text        NOT NULL,
  template_name      text        NOT NULL CHECK (template_name ~ '^[a-z0-9_]+$'),
  language           text        NOT NULL,
  category           text        NOT NULL CHECK (category IN ('UTILITY','MARKETING','AUTHENTICATION')),
  body_text          text,
  variable_names     text[]      NOT NULL DEFAULT '{}',
  variable_examples  text[]      NOT NULL DEFAULT '{}',
  test_only          boolean     NOT NULL DEFAULT false,   -- e.g. Meta's hello_world sample: TEST_API numbers only
  PRIMARY KEY (template_name, language)
);

CREATE TABLE IF NOT EXISTS wa.test_results (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id      text        NOT NULL,
  scenario    text        NOT NULL,
  environment text        NOT NULL,
  result      text        NOT NULL CHECK (result IN ('PASS','FAIL','SKIPPED')),
  details     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 2026-11-09 upgrades (idempotent; also applied to existing databases)
--   * per-clinic Google Maps link and message style (professional | friendly)
--   * templates carry a style; 'classic' = the first approved set (kept as fallback),
--     'meta_sample' = Meta's hello_world
-- ---------------------------------------------------------------------
ALTER TABLE wa.clinic_config ADD COLUMN IF NOT EXISTS clinic_maps_url text;
ALTER TABLE wa.clinic_config ADD COLUMN IF NOT EXISTS message_style text NOT NULL DEFAULT 'professional';
ALTER TABLE wa.template_catalog ADD COLUMN IF NOT EXISTS style text NOT NULL DEFAULT 'classic';
ALTER TABLE wa.template_catalog ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE wa.whatsapp_templates ADD COLUMN IF NOT EXISTS style text NOT NULL DEFAULT 'classic';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clinic_maps_url_https') THEN
    ALTER TABLE wa.clinic_config ADD CONSTRAINT clinic_maps_url_https
      CHECK (clinic_maps_url IS NULL OR (clinic_maps_url ~ '^https://[^\s]+$' AND length(clinic_maps_url) <= 300));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clinic_message_style_chk') THEN
    ALTER TABLE wa.clinic_config ADD CONSTRAINT clinic_message_style_chk CHECK (message_style IN ('professional','friendly'));
  END IF;
END $$;

-- 2026-11-14: quick-reply buttons on templates. [{ "text": "Confirm", "action": "CONFIRM" }, ...] (max 3)
ALTER TABLE wa.template_catalog   ADD COLUMN IF NOT EXISTS buttons jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE wa.whatsapp_templates ADD COLUMN IF NOT EXISTS buttons jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE wa.inbound_messages   ADD COLUMN IF NOT EXISTS appointment_id bigint;   -- the appointment a button tap referred to

-- 2026-11-15: Meta auto-upgraded v26.0 calls to v27.0 and announced v26.0's deprecation → v27.0 everywhere.
ALTER TABLE wa.whatsapp_accounts ALTER COLUMN graph_api_version SET DEFAULT 'v27.0';
UPDATE wa.whatsapp_accounts SET graph_api_version = 'v27.0' WHERE graph_api_version = 'v26.0';

-- 2026-11-19: FOLLOW-UP TRACKING. After a visit the patient taps when the doctor asked them to come back
-- (or staff send it with the completion). Then at most 2 WhatsApp reminders; a patient who still has not
-- booked goes on the clinic's daily call list. One row per completed visit.
CREATE TABLE IF NOT EXISTS wa.followups (
  followup_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id              bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_id             bigint      NOT NULL REFERENCES wa.patients(patient_id),
  doctor_id              bigint      NOT NULL REFERENCES wa.doctors(doctor_id),
  source_appointment_id  bigint      NOT NULL UNIQUE REFERENCES wa.appointments(appointment_id),
  interval_days          integer     CHECK (interval_days IS NULL OR interval_days BETWEEN 1 AND 366),
  due_date               date,
  status                 text        NOT NULL CHECK (status IN ('scheduled','not_needed','booked','missed','cancelled')),
  chosen_by              text        NOT NULL CHECK (chosen_by IN ('patient','staff')),
  chosen_at              timestamptz NOT NULL DEFAULT now(),
  booked_appointment_id  bigint      REFERENCES wa.appointments(appointment_id),
  call_listed_at         timestamptz,
  is_test                boolean     NOT NULL DEFAULT false,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'not_needed') = (due_date IS NULL))
);
CREATE INDEX IF NOT EXISTS followups_due_idx     ON wa.followups (clinic_id, status, due_date);
CREATE INDEX IF NOT EXISTS followups_patient_idx ON wa.followups (patient_id, chosen_at DESC);
-- Each doctor's own booking page (sent in follow-up reminders). Doctors without one go straight to the call list.
ALTER TABLE wa.doctors ADD COLUMN IF NOT EXISTS booking_url text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doctors_booking_url_https') THEN
    ALTER TABLE wa.doctors ADD CONSTRAINT doctors_booking_url_https CHECK (booking_url IS NULL OR booking_url ~ '^https://[^\s]+$');
  END IF;
END $$;
-- New job types and consent purpose (existing databases).
ALTER TABLE wa.reminder_jobs DROP CONSTRAINT IF EXISTS reminder_jobs_reminder_type_check;
ALTER TABLE wa.reminder_jobs ADD CONSTRAINT reminder_jobs_reminder_type_check
  CHECK (reminder_type IN ('reminder_24h','reminder_2h','post_visit_followup','feedback_request','followup_reminder','followup_last_call',
                           'late_notice'));   -- late_notice (2026-11-26): same-day booking while the doctor is running late
ALTER TABLE wa.patient_consents DROP CONSTRAINT IF EXISTS patient_consents_purpose_check;
ALTER TABLE wa.patient_consents ADD CONSTRAINT patient_consents_purpose_check
  CHECK (purpose IN ('appointment_updates','feedback','followup'));

-- updated_at triggers
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clinic_config','doctors','patients','appointments','whatsapp_accounts',
                           'whatsapp_templates','reminder_jobs','whatsapp_message_logs','followups']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS set_updated_at ON wa.%I', t);
    EXECUTE format('CREATE TRIGGER set_updated_at BEFORE UPDATE ON wa.%I FOR EACH ROW EXECUTE FUNCTION wa.tg_set_updated_at()', t);
  END LOOP;
END $$;

INSERT INTO wa.schema_migrations(version) VALUES ('001_schema') ON CONFLICT DO NOTHING;
COMMIT;

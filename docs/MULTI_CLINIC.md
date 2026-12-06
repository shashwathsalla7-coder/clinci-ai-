# Multi-clinic (SaaS) conversion — 2026-11-08

## Why
The first build served ONE clinic. `wa.default_clinic()` returned "the first active clinic", so with a
second clinic every booking, message, setting and alert would have silently been treated as clinic #1
(wrong WhatsApp number, wrong clinic name in messages, shared opt-outs). For a SaaS that is a data-leak bug.

## How a clinic is identified now (no default clinic anywhere)
| Event | Clinic comes from |
|---|---|
| Cal.com booking webhook | event type → doctor → clinic (`doctors.calcom_event_type_id` is unique) |
| Reminders / follow-ups / sends | the appointment's `clinic_id` |
| Inbound WhatsApp message | the number it was sent TO (`metadata.phone_number_id` → `whatsapp_accounts`, unique) |
| Staff "consultation completed" | the clinic's own staff token (stored as SHA-256) |
| Platform admin API | platform admin token (`wa.app_secrets.platform_admin_token`) |

## What changed
**Database**
- New `wa.platform_settings` (defaults for all clinics); `wa.automation_settings` now holds per-clinic overrides only.
  `wa.setting(key, clinic)` = clinic override, else platform default.
- New `wa.clinic_secrets` (Cal.com API key per clinic; staff token hash). n8n's DB role cannot read it.
- New `wa.template_catalog`; templates are copied (as DRAFT) to each WhatsApp number a clinic connects.
- `clinic_config.clinic_slug` (unique tenant key) + `contact_email`; `failed_jobs.clinic_id`; `whatsapp_accounts.phone_number_id` unique.
- `doctors.calcom_account_key` removed (no per-doctor n8n credentials any more).
- Environment per clinic = lower of platform cap and clinic setting (`wa.clinic_environment`). New clinics start in DRY_RUN.
  LIVE needs the platform master switch AND the clinic's own `authorize_live`.
- Suspended clinics (`set_clinic_active false`): no bookings processed, no messages, staff token stops working.
- Alerts: "patient needs staff" goes to that clinic's `staff_alert_email`; everything else to the platform `admin_alert_email`.
- New `wa.fn_platform_action` (onboard_clinic, add_doctor, set_calcom_key, rotate_staff_token, register_whatsapp,
  authorize_live, set_clinic_setting, set_clinic_active, get_clinic).
- Seed: Dr Ravi & Dr Ram are onboarded as clinic `pilot-clinic` through that same API.

**Workflows**
- WA-01: one "Get Booking" call using the clinic's own Cal.com key (was a hard-coded Ravi/Ram switch with 2 credentials).
  Successful executions are not saved (the key is in the lookup output).
- WA-03/05: inbound messages routed by receiving number; replies sent from the same clinic's number.
- WA-04: one alert email per recipient.
- WA-30: clinic_id taken from the verified staff token, never from the request body.
- NEW WA-06 Platform Admin API `POST /webhook/wa/platform/clinics` (executions never saved).
- WA-90 / WA-9x tests target the pilot clinic.

## Verification (offline)
- DB: 52/52 (43 original + 9 multi-clinic isolation tests: onboarding validation, number theft, consent/opt-out
  isolation, cross-clinic send refusal, idempotency-key reuse, staff token scoping/rotation, per-clinic settings,
  suspension, alert routing, no secrets in get_clinic).
- Code nodes: 61/61. Workflow validator: 21 workflows, 0 issues.
- NOT yet run inside n8n or real PostgreSQL (Docker engine not starting until the PC is restarted).

## Known limits / open items
1. Cal.com key is stored in clear in `wa.clinic_secrets` (protected by DB permissions, not encrypted) and appears in
   FAILED WA-01 execution data. Next: encrypt at rest or move to Cal.com Platform OAuth.
2. One platform WhatsApp token sends for all clinics → requires becoming a Meta Tech Provider (Embedded Signup).
3. One platform Cal.com webhook secret → every clinic's Cal.com webhook must be created with it (do it during onboarding).
4. The pilot's seeded staff token is discarded: run `rotate_staff_token` for `pilot-clinic` to get a usable one.
5. Commercial: confirm n8n licensing (Sustainable Use License vs Embed) before charging clinics.

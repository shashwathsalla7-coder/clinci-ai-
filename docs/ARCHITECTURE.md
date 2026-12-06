# Architecture

## In one picture

```
 Cal.com ─(signed webhook)─► WA-01 Event Router ──► Cal.com API (authoritative booking)
                                   │
                         wa.fn_apply_booking_state   ◄── single booking state machine (DB)
                    ┌──────────────┼───────────────┐
              WA-10 Confirm   WA-11 Cancel    WA-12 Reschedule
                    │               │               │
                    └──────► WA-02 Message Engine ◄─┴──── WA-21 Dispatcher ◄── reminder_jobs (DB)
                                   │                          ▲   every 5 min, SKIP LOCKED
                             Meta Cloud API                    │
                                   │                     WA-20 Scheduler · WA-31 Follow-up · WA-32 Feedback
 Meta ─(signed webhook)─► WA-03 Status Listener ──► WA-05 Inbound (STOP/START/YES/escalate)
                                                         │
 Errors from any workflow ─► WA-04 Error Handler ─► failed_jobs + admin_alerts ─► email
 WA-00 Health (15 min) · retention cleanup (daily) · GET /webhook/wa/health
```

## Key decisions (and why, in plain words)

1. **The database decides; n8n moves data.** Every rule that must never be wrong (is this a duplicate? did the time change? is consent there? may we send in LIVE?) is one PostgreSQL function running in one transaction. *Example:* two copies of the same Cal.com webhook arrive at the same moment. Both reach `fn_apply_booking_state`, but the row lock means the second one sees "already confirmed, already notified" and returns `none`.

2. **Webhooks are signals, the API is the truth.** WA-01 re-reads the booking from Cal.com before acting, so an old or duplicated webhook can't make us send a wrong time.

3. **One message engine.** All patient sends go through WA-02. Order of checks: idempotency → phone → opt-out → consent → test allow-list → account → LIVE switch → template approved → variable count/format. Only then is Meta called.

4. **Idempotency keys** make each message happen at most once per environment: `confirm:<uid>`, `cancel:<uid>`, `resched:<new uid>`, `job:<appointment>:<type>:v<version>`, `reply:<inbound wamid>`.

5. **schedule_version** invalidates old reminders. Cancel or reschedule bumps it. A job created for v1 that is already being processed when the appointment moves to v2 is skipped at send time (`SCHEDULE_VERSION_CHANGED`).

6. **One dispatcher, not one timer per patient.** `fn_claim_due_jobs` does `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED LIMIT 25)`: two runs can never claim the same job. Claims are leases (10 min). If n8n dies, `fn_recover_stale_claims` looks at the message log before deciding.

7. **Uncertain ≠ failed.** If Meta times out, the request may still have been accepted. Such messages become `uncertain`, are **never** resent automatically, and raise an alert. Every send carries `biz_opaque_callback_data = <idempotency key>|<env>`, so if Meta later reports it as sent, WA-03 matches it and marks it sent (reconciliation). Exactly-once delivery is not claimed. Meta's API offers no idempotency guarantee; we provide *at-most-once automatic sending* plus reconciliation.

8. **Three environments, one switch, capped by the DB.** `messaging_environment` is the ceiling: a workflow can ask for less (tests force DRY_RUN) but never more. LIVE also needs `live_messaging_enabled`, an authorised LIVE account row, and a separate n8n credential.

9. **No patient data in logs.** Message logs store IDs, template name, status and codes, never message bodies. Error text is sanitised (numbers/emails masked). Inbound text is kept 30 days for staff, then purged. Phones in logs are masked after 180 days.

10. **Secrets never in workflow JSON.** The platform Meta token and SMTP live in n8n credentials. Webhook secrets and the platform admin token live in `wa.app_secrets`; each clinic's Cal.com key and staff-token hash live in `wa.clinic_secrets`. The n8n DB user cannot read either table; only SECURITY DEFINER functions can.

## Message engine contract (WA-02)

Input (one item):
```json
{ "appointment_id": 12, "patient_name": "Test Patient", "patient_phone": "919876543210",
  "template_name": "appointment_confirmation", "template_language": "en",
  "template_variables": ["Asha","Dr Ravi","Clinic","Mon, 10 Nov 2026","10:30 AM"],
  "clinic_timezone": "Asia/Kolkata", "consent_status": true,
  "message_type": "appointment_confirmation", "idempotency_key": "confirm:bk_001",
  "environment": "DRY_RUN", "reminder_job_id": null,
  "message_kind": "template" }
```
Output:
```json
{ "status": "accepted|dry_run|blocked|duplicate|uncertain|in_progress|failed",
  "reason": "NO_CONSENT | TEMPLATE_NOT_APPROVED | rate_limit:130429 | …",
  "retryable": false, "error_code": null, "error_class": null,
  "log_id": 41, "whatsapp_message_id": "wamid…", "environment": "TEST_API", "warnings": [] }
```

## Meta error handling (codes from developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes, 2026-11-08)

| Class | Codes | Retry? |
|---|---|---|
| rate_limit | 4, 80007, 130429, 131048, 131056 | yes, exponential backoff |
| network/service | 1, 2, 131000, 131016, 131057, HTTP 5xx | yes |
| authentication | 0, 190, HTTP 401 | no → critical alert |
| authorization | 3, 10, 200–299, 131005, HTTP 403 | no → critical alert |
| template | 132000, 132001, 132005, 132007, 132012, 132015, 132016, 132068, 132069, 135000 | no |
| validation | 100, 131008, 131009, 131021, 131030 (recipient not in test list), 131051 | no |
| policy | 131047 (24h window), 131050, 131031, 368 | no |
| configuration | 131037, 131042, 131045, 133010, missing credential | no |
| uncertain | timeout, ECONNRESET, socket hang up, 2xx without id | **never auto-retried** |

## Tables

13 core: `clinic_config, doctors, patients, appointments, reminder_jobs, whatsapp_accounts, whatsapp_templates, whatsapp_message_logs, webhook_events, patient_consents, failed_jobs, automation_settings, audit_logs`.
Supporting: `webhook_payloads` (30-day PII-free event summaries), `inbound_messages`, `staff_escalations`, `admin_alerts`, `app_secrets` (platform), `clinic_secrets` (per clinic), `platform_settings`, `template_catalog`, `test_results`, `schema_migrations`.

## Capacity

Dispatcher: 25 jobs / 5 min = 300/hour, sequential sends, shared by ALL clinics. Roughly 20–40 small clinics fit. Revisit (bigger batch, n8n queue mode with workers) above ~2,000 messages/day.

## Multi-clinic (SaaS) — implemented 2026-11-08

One set of workflows and one database serve every clinic; there is no default clinic.
The clinic is resolved from the data: event type → doctor → clinic (Cal.com), appointment → clinic
(reminders, sends), receiving `phone_number_id` → clinic (inbound WhatsApp), staff token → clinic (WA-30).
Settings = platform defaults (`wa.platform_settings`) + per-clinic overrides. Each clinic starts in DRY_RUN;
LIVE needs the platform switch and the clinic's own `authorize_live`. Clinics are onboarded and managed through
WA-06 (`wa.fn_platform_action`). Full details, tests and open items: [MULTI_CLINIC.md](MULTI_CLINIC.md).

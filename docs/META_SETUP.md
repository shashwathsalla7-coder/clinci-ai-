# Meta WhatsApp Cloud API — setup guide

Official docs: developers.facebook.com/docs/whatsapp/cloud-api · Graph API version pinned: **v27.0**
(2026-11-15: moved from v26.0 after Meta auto-upgraded our v26.0 calls to v27.0 and announced v26.0 will be deprecated).
Change it per account in `wa.whatsapp_accounts.graph_api_version` — no workflow edit needed.

**Never paste into chat:** access tokens, App Secret, OTPs, passwords, payment details.

---

## Part A — TEST environment (already partly done)

| # | Task | Status (2026-11-08) |
|---|---|---|
| T1 | Meta Developer account | ✅ exists (app "ai receptionist", id 9000000000000003) |
| T2 | Business Portfolio | ✅ test WABA exists |
| T3 | Developer app | ✅ |
| T4 | WhatsApp product added | ✅ |
| T5 | Test sender | ✅ +1 555-143-0576, phone number ID 9000000000000002, WABA 1111547874812779 — verified by Graph API |
| T6 | Temporary token | ⚠️ the one shared in chat **expired 03:30 IST** and must be treated as exposed. Generate a fresh one (API Setup → *Generate access token*) and paste it **only** into the n8n credential `WA – TEST sender` |
| T7 | App Secret for webhook signatures | ⏳ App → Settings → Basic → **App secret → Show**. Insert it in psql (RUNBOOK Step 6). |
| T8 | Verify your own phone as test recipient | ⏳ API Setup → **To** → *Manage phone number list* → add → enter OTP on Meta's page |
| T9 | Send hello_world from the Meta dashboard | ⏳ API Setup → *Send message* → check your phone |
| T10 | Send hello_world from n8n | ⏳ WA-90 last node, after your approval (RUNBOOK Step 10) |
| T11 | Webhook | ⏳ App → WhatsApp → **Configuration** → Callback URL `https://<public host>/webhook/wa/meta`, Verify token = `meta_webhook_verify_token` from psql → **Verify and save** → subscribe field **messages** |

T11 needs a public HTTPS URL. A quick Cloudflare tunnel is acceptable **for this test only**; its URL changes on restart, so production uses the server in Part C.

## Part B — Template submission

Exact bodies, categories, variable order and examples: `templates/meta-templates.json` (automatically checked against the DB registry by `db/test/run-db-tests.mjs`).

WhatsApp Manager route: business.facebook.com → WhatsApp Manager → **Message templates** → Create template → Category (Utility) → Name (exact) → Language **English** → paste body → add sample values in the same order → Submit.

API route (Claude can do this only after you approve the exact templates; uses the account's token from n8n):
`POST https://graph.facebook.com/v27.0/<WABA_ID>/message_templates` with each JSON object as the body.

After approval, run **WA-90** → it syncs status into `wa.whatsapp_templates`. The engine refuses to send any template whose status is not `APPROVED` (except DRY_RUN, which only warns).

Notes:
- The **test WABA and the production WABA are different accounts**: templates must be created and approved **in each**. Rows exist per account in `wa.whatsapp_templates`.
- Meta may re-categorise `post_visit_followup` as MARKETING. If that happens, record it, and keep it out of UTILITY flows.
- `feedback_request` is MARKETING by design and is disabled until you enable WA-32 and collect `feedback` consent.

## Part C — PRODUCTION (clinic's own number)

| # | Task | Who | Notes |
|---|---|---|---|
| P1 | Clinic's Business Portfolio (or reuse) | 👤 | Business name exactly as on registration documents |
| P2 | Create the clinic WABA in the portfolio | 👤 | WhatsApp Manager → Add WhatsApp account |
| P3 | Add & verify the clinic phone number (SMS/voice OTP) | 👤 | The number must not be active in the WhatsApp/WhatsApp Business **app**, or must be migrated |
| P4 | Display name approval | 👤 | Must match the clinic's brand |
| P5 | Business verification | 👤 | Security Center → Start verification (registration certificate / GST etc.) |
| P6 | Payment method on the WABA | 👤 | WhatsApp Manager → Payment settings. Business-initiated templates are charged per Meta's current pricing |
| P7 | **System user** + permanent token | 👤 | Business Settings → Users → System users → Add (Admin) → Assign assets: the app + the WABA (full control) → *Generate new token* with `whatsapp_business_messaging` + `whatsapp_business_management`. Paste only into a new n8n credential `WA – LIVE sender` |
| P8 | Webhook for the production app/WABA | 👤 | Same as T11 with the production URL; subscribe the WABA to the app |
| P9 | Register in the DB (disabled) | 👤 psql or WA-06 | `SELECT wa.fn_platform_action('{"action":"register_whatsapp","clinic_slug":"pilot-clinic","environment":"LIVE","waba_id":"<waba>","phone_number_id":"<phone id>","display_phone_number":"<display>"}');` — the number starts DISABLED and gets all templates as DRAFT. Going LIVE later is a separate `authorize_live` action (confirm=true, authorized_by). |
| P10 | Approve production templates | 👤 | Part B in the production WABA |
| P11 | Written LIVE authorisation | 👤 | Only then: `UPDATE wa.whatsapp_accounts SET enabled=true, live_authorized_by='<your name>', live_authorized_at=now() WHERE environment='LIVE';` + `live_messaging_enabled=true` + `messaging_environment="LIVE"` |

## Customer-service window and templates

- Business-initiated messages (confirmations, reminders, cancellations, follow-ups) are **always templates**.
- Free text is only used for fixed acknowledgements to a patient's own message, and the engine checks the patient wrote within the last **24 hours** (`OUTSIDE_SERVICE_WINDOW` otherwise).

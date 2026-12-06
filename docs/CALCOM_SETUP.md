# Cal.com integration

Verified from Cal.com docs (2026-11-08):
- Webhook signature header **`x-cal-signature-256`** = HMAC-SHA256 of the raw body with the webhook secret (hex). Verified in the DB (`wa.fn_verify_signature`).
- Most events: `{ triggerEvent, createdAt, payload: {...} }`. **MEETING_STARTED / MEETING_ENDED are flat** (fields at top level) — handled.
- `GET /v2/bookings/{uid}` needs header **`cal-api-version: 2026-02-25`**. Booking `status` is one of `accepted | pending | cancelled | rejected | awaiting_host`; the response carries `rescheduledFromUid`, `rescheduledToUid`, `updatedAt`, `attendees[].phoneNumber`, `bookingFieldsResponses`.

## How events flow

```
Cal.com webhook ──► WA-01: verify signature ─► dedupe ─► 200 OK to Cal.com
                         └─► GET /v2/bookings/{uid}   (authoritative state, per-doctor API key)
                               └─► wa.fn_apply_booking_state  ─► WA-10 / WA-11 / WA-12 / nothing
```
The webhook payload is only a *signal*. Status, times and reschedule links always come from the API response, so a late or duplicated webhook cannot send a wrong message.

## Found in your current setup (inspection 2026-11-08)

- Two Cal.com accounts/keys: **Dr Ravi → event type 7242057**, **Dr Ram → 1000001** (from your existing workflows). WA-01 picks the right key from `wa.doctors.calcom_account_key`.
- Existing active n8n workflows call Cal.com **with API keys typed into the nodes** (3 different keys). Rotate them and use credentials (blocker B1).
- **Critical gap for WhatsApp:** OmniDimension books through `Multi-Doctor Calendar — Ravi & Ram` sending only **name + email**. Without a phone number there is nothing to message. See "Changes needed" below.

## Setup steps (👤 you, in Cal.com — once per doctor account)

1. **Phone field** — Event types → (each event type) → Advanced → Booking questions → enable **Phone number** (`attendeePhoneNumber`) and make it **required**.
2. **Consent field** — add a booking question, type *Checkbox*, identifier **`whatsapp_consent`**, label: *"Send me appointment updates on WhatsApp"*. Not pre-ticked.
3. **Webhook** — Settings → Developer → Webhooks → New:
   - Subscriber URL: `https://<public host>/webhook/wa/calcom`
   - Secret: the value of `calcom_webhook_secret` from psql (RUNBOOK Step 6)
   - Triggers: Booking Created, Booking Rescheduled, Booking Cancelled, Booking Requested, Booking Rejected (Meeting Ended optional — logged only)
   - Payload template: leave default
4. Click **Ping test**. Expected: HTTP 200 `{"ok":true,"ping":true}` and nothing else happens.

Do steps 1–4 in **both** doctors' Cal.com accounts.

## Changes needed in the OmniDimension booking path (needs your approval — existing workflow)

The active workflow `UuPkGejHy0cBkOqs` creates bookings with `attendee: { name, email, timeZone }`. Proposed change (Claude will back up the workflow first):
- accept `patient_phone` and `whatsapp_consent` from OmniDimension,
- send `attendee.phoneNumber` (E.164, e.g. `+919876543210`) and `bookingFieldsResponses.whatsapp_consent`,
- move the Cal.com keys into the two new credentials.

In OmniDimension, the receptionist's booking tool must collect the caller's WhatsApp number and ask the consent question verbatim: *"May we send your appointment confirmation and reminders on WhatsApp?"*

Because OmniDimension writes **into Cal.com**, Cal.com stays the single source of truth and its webhook triggers WA-01 — do **not** add a second trigger from OmniDimension, or patients would be notified twice.

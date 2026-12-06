# Runbook — from files to working DRY_RUN system

Do the steps in order. Each step shows **who** does it, the exact command, and what you should see.
Never paste passwords, tokens, OTPs or App Secrets into the Claude chat.

Legend: 👤 = you (needs your PC / accounts) · 🤖 = Claude can do it once n8n MCP is connected

---

## Step 1 👤 Start n8n and reconnect Claude

```powershell
npx n8n
```
Expected: `Editor is now accessible via: http://localhost:5678`

Then in an interactive `claude` terminal run `/mcp` → **n8n** → **Authenticate** → allow in the browser.
Expected: `n8n ✔ connected`. Start a new Claude session and say **"n8n connected"**.

## Step 2 👤 Back up n8n before anything changes

Stop n8n (Ctrl+C in its window) and copy its data folder:
```powershell
Copy-Item -Recurse "$env:USERPROFILE\.n8n" "$env:USERPROFILE\n8n-backup-$(Get-Date -Format yyyyMMdd-HHmm)"
```
Expected: a new folder `n8n-backup-2026…` in your user folder. It contains `config` (the encryption key) and `database.sqlite`. Keep it private. Start n8n again.

## Step 3 👤 Install Docker Desktop

See the instructions already given in chat (docker.com → Download for Windows – AMD64 → WSL 2 → restart).
Verify:
```powershell
docker --version
```
```powershell
docker run --rm hello-world
```
Expected: `Docker version 2x.x.x` and `Hello from Docker!`

## Step 4 👤 Start the clinic database (DEV)

From the project folder:
```powershell
cd docker\dev
Copy-Item .env.example .env
notepad .env
```
In Notepad set `WA_OWNER_PASSWORD=` to a long password you choose. Save, close.
```powershell
docker compose up -d
```
```powershell
docker compose ps
```
Expected: `wa-postgres ... Up ... (healthy)` (wait ~20 s for healthy).

Verify the schema loaded:
```powershell
docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -Atc "SELECT string_agg(version, ', ' ORDER BY version) FROM wa.schema_migrations"
```
Expected: `001_schema, 002_functions, 003_seed, 004_security`

> ⚠️ **Emoji / UTF-8 rule.** Never pipe a `.sql` file into psql from Windows PowerShell (`Get-Content x.sql | docker exec -i ...`): PowerShell re-encodes UTF-8, so `✅` is stored as `âœ…` and that broken text gets submitted to Meta (happened 2026-11-09, fixed 2026-11-11 with `db/005_fix_template_emoji.sql`). Copy the file into the container and run it there:
> ```powershell
> docker cp db\005_fix_template_emoji.sql wa-postgres:/tmp/f.sql
> docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -v ON_ERROR_STOP=1 -f /tmp/f.sql
> ```
> Check: `SELECT count(*) FROM wa.template_catalog WHERE body_text ~ '(â|ð|Ã|Â)'` must be `0`.

```powershell
docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -c "SELECT doctor_key, display_name, calcom_event_type_id FROM wa.doctors"
```
Expected: two rows — `ravi | Dr Ravi | 7242057` and `ram | Dr Ram | 1000001`.

## Step 5 👤 Set the n8n database user's password (inside psql, never in chat)

```powershell
docker exec -it wa-postgres psql -U wa_owner -d whatsapp_automation
```
At the `whatsapp_automation=#` prompt:
```
\password wa_app
```
Type a new password twice (nothing is shown while typing). Then, still in psql, set your clinic's real name and phone:
```sql
UPDATE wa.clinic_config SET clinic_name = 'Your Clinic Name', clinic_phone_display = '+91 XXXXX XXXXX';
\q
```

## Step 6 👤 Generate the webhook secrets (in the database, never in chat)

```powershell
docker exec -it wa-postgres psql -U wa_owner -d whatsapp_automation
```
```sql
INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES
 ('calcom_webhook_secret',     encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex')),
 ('meta_webhook_verify_token', encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex')),
 ('platform_admin_token',      encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex'));
```
Expected: `INSERT 0 3`. These are PLATFORM secrets (one set for the whole SaaS). `platform_admin_token` protects WA-06 (clinic onboarding); only your own backend uses it.

Per-clinic secrets are set through the platform API, never by hand:
```sql
-- pilot clinic: its Cal.com key (one key for the clinic's Cal.com account) and a staff token (shown once)
SELECT wa.fn_platform_action('{"action":"set_calcom_key","clinic_slug":"pilot-clinic","calcom_api_key":"<type the NEW Cal.com key here>"}');
SELECT wa.fn_platform_action('{"action":"rotate_staff_token","clinic_slug":"pilot-clinic"}') ->> 'staff_api_token';
```
Give the staff token to the clinic's reception system; it is stored only as a hash.

The Meta **App Secret** is added later (docs/META_SETUP.md T7):
```sql
INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('meta_app_secret', '<type it here yourself>');
```
To read a value when a dashboard asks for it: `SELECT secret_value FROM wa.app_secrets WHERE secret_name = 'calcom_webhook_secret';`

## Step 7 👤 Create the n8n credentials (n8n → Overview → Credentials → Create)

| Credential name (exact) | Type | Fields |
|---|---|---|
| `WA Postgres (whatsapp_automation)` | Postgres | Host `127.0.0.1` (NOT `localhost`: n8n resolves that to IPv6 `::1`, which Docker does not listen on), Port `5433`, Database `whatsapp_automation`, User `wa_app`, Password = from Step 5, SSL `disable` |
| `WA – TEST sender` | WhatsApp API | Access Token = Meta test token (new one; yesterday's expired 03:30 IST), Business Account ID `1111547874812779` |
| `WA Alerts SMTP` *(optional)* | SMTP | your mail provider's SMTP settings |

No Cal.com credentials in n8n any more: each clinic's Cal.com key is stored per clinic (Step 6).
Do **not** create `WA – LIVE sender` yet.
Expected for Postgres: **Connection tested successfully**.

> Recommended first: rotate the three Cal.com keys that are hard-coded in your existing workflows (blocker B1) and store only the new one via `set_calcom_key`.

## Step 8 🤖 Import the 21 workflows (Claude does this via MCP, or you run the script)

Option A (Claude, after MCP is connected): Claude reads credential IDs with `list_credentials`, imports each `workflows/WA-xx.json` in dependency order, never activating.

Option B (you): n8n → Settings → **n8n API** → *Create an API key*. In PowerShell (key stays in your terminal):
```powershell
Copy-Item deploy\credentials.example.json deploy\credentials.json
notepad deploy\credentials.json      # paste the credential IDs (from each credential's URL in n8n)
$env:N8N_API_KEY = Read-Host "n8n API key"
node tools\deploy-workflows.mjs --dry-run
node tools\deploy-workflows.mjs
```
Expected: 21 lines `CREATE  WA-xx ... (inactive)` and `Nothing was activated.`

## Step 9 🤖 DRY_RUN tests (no message can leave the system)

Confirm the guard first:
```powershell
docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -Atc "SELECT setting_value FROM wa.platform_settings WHERE setting_key='messaging_environment'"
```
Expected: `"DRY_RUN"` (the platform cap: no clinic can send above it)

Run, in this order (n8n editor → open workflow → **Execute workflow**): **WA-91, WA-92, WA-93, WA-94, WA-95**.
Results:
```powershell
docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -c "SELECT scenario, result FROM wa.test_results ORDER BY id DESC LIMIT 30"
```
Expected: every row `PASS`. Any `FAIL` → stop; Claude diagnoses from the execution before changing anything.

Concurrency proof on the real database (scenario 21):
```powershell
powershell -ExecutionPolicy Bypass -File db\test\concurrency-test.ps1
```
Expected: `PASS: two concurrent dispatchers claimed disjoint job sets`.

## Step 10 👤+🤖 TEST_API (Meta test number → only your own verified phone)

1. 👤 Meta dashboard → WhatsApp → API Setup → **To** → add & verify **your own** number (OTP goes to your phone; don't share it).
2. 👤 In psql, allow only that number and register it as a consenting test contact:
```sql
SELECT wa.fn_platform_action('{"action":"set_clinic_setting","clinic_slug":"pilot-clinic","setting_key":"test_recipient_allowlist","setting_value":["91XXXXXXXXXX"]}');
INSERT INTO wa.patients(clinic_id, full_name, phone_e164, is_test)
  SELECT clinic_id, 'Operator Test', '91XXXXXXXXXX', true FROM wa.clinic_config WHERE clinic_slug = 'pilot-clinic';
INSERT INTO wa.patient_consents(patient_id, purpose, status, source, evidence, recorded_by)
  SELECT patient_id, 'appointment_updates', 'granted', 'test', 'Operator own number', 'operator' FROM wa.patients WHERE phone_e164 = '91XXXXXXXXXX';
```
3. 🤖 Run **WA-90** (read-only): token, phone number, template sync → `wa.test_results` API-1..3 PASS.
4. 👤 **Approve** one `hello_world` send to your phone → 🤖 enables the last WA-90 node, runs it once, disables it again.
5. Expected on your phone: Meta's "Hello World" message. Expected in DB: one `connectivity_test` log `accepted` → then `sent`/`delivered` once WA-03 is reachable by Meta.

## Step 11 Activate in this order (only after Step 9 is all PASS)

| Order | Workflow | Why |
|---|---|---|
| 1 | WA-21 Central Reminder Dispatcher | runs every 5 min (DRY_RUN until you switch) |
| 2 | WA-00 Health Check | heartbeat + token check |
| 3 | WA-03 Message Status Listener | Meta callback URL must answer before Meta verification |
| 4 | WA-01 Event Router | Cal.com webhook endpoint |
| 5 | WA-30 Consultation Completion | staff endpoint |

Sub-workflows (WA-02, 04, 05, 10, 11, 12, 20, 31, 32) never need activation.

## Switching environments (operator only)

```sql
-- DRY_RUN -> TEST_API (only allow-listed numbers can receive)
UPDATE wa.automation_settings SET setting_value = '"TEST_API"', updated_by = 'operator' WHERE setting_key = 'messaging_environment';
```
LIVE requires ALL of: LIVE account row with `enabled = true` and `live_authorized_at` set, `live_messaging_enabled = true`, `messaging_environment = "LIVE"`, the `WA – LIVE sender` credential, approved LIVE templates. See docs/META_SETUP.md P9. **Claude will not perform this switch without your written approval.**

Emergency stop (all reminders): `UPDATE wa.automation_settings SET setting_value='false' WHERE setting_key='dispatcher_enabled';`
Emergency stop (all sends): set `messaging_environment` back to `"DRY_RUN"`.

## New clinic: WhatsApp setup by hand (when Meta Embedded Signup / Tech Provider is not available)

1. The clinic gives our Meta business **partner access** to its WhatsApp Business Account (Meta Business Settings → Partners), so our system-user token can manage it.
2. Onboard the clinic and register its number with the Platform Admin API (WA-06): `onboard_clinic`, then `register_whatsapp` with its `waba_id` and `phone_number_id`. This copies the template set to the clinic.
3. Run the setup steps with WA-09 (`node tools/whatsapp-setup.mjs <clinic_slug> <action> [TEST_API|LIVE] [templates]`):

| Step | Command | What it does |
|---|---|---|
| a | `node tools/whatsapp-setup.mjs <clinic> check` | Is our app connected to the clinic's account? Phone number status and quality |
| b | `node tools/whatsapp-setup.mjs <clinic> connect` | Connects our app: delivery reports and patient replies start arriving |
| c | `node tools/whatsapp-setup.mjs <clinic> submit_templates` | Sends the clinic's templates to Meta for approval |
| d | `node tools/whatsapp-setup.mjs <clinic> sync_status` | Reads approval status (WA-08 also does this every 30 min) |
| e | `node tools/whatsapp-setup.mjs <clinic> fix_template TEST_API <name,...>` | Re-sends the stored text of templates Meta rejected (after fixing them in tools/template-defs.mjs + the DB) |

Every answer is a short plain report. The admin token is read from the database and never printed. LIVE accounts need the LIVE WhatsApp credential in n8n first (WA-09's LIVE node stays disabled until then).

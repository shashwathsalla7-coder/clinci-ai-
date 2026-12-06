# Test plan and results

Three layers. A scenario is only **PASS** when an actual execution proves it. "Not run" means exactly that.

| Layer | Tool | Where it runs | Status 2026-11-08 |
|---|---|---|---|
| L1 Database logic | `db/test/run-db-tests.mjs` (PGlite = real PostgreSQL 17 engine in WASM) | offline, this PC | **43/43 PASS** |
| L1 Code-node logic | `tools/test-code-nodes.mjs` | offline | **56/56 PASS** |
| L1 Workflow structure | `tools/validate-workflows.mjs` (n8n-nodes-base 2.46.6 + n8n's own parameter checker) | offline | **20/20 workflows, 0 issues** (negative control: 7/7 planted defects caught) |
| L2 n8n DRY_RUN | WA-91…WA-95 inside n8n, results in `wa.test_results` | your n8n + Docker Postgres | **Not run** (n8n offline, Docker not installed) |
| L3 TEST_API | WA-90 + operator phone | Meta test number | **Not run** |
| L3 LIVE | clinic number | — | **Not authorised** |

Re-run L1 any time:
```powershell
cd db\test; npm install; node run-db-tests.mjs; cd ..\..
node tools\test-code-nodes.mjs
node tools\validate-workflows.mjs
```

## The 22 required scenarios

| # | Scenario | L1 (offline) | L2 DRY_RUN workflow | L3 |
|---|---|---|---|---|
| 1 | Appointment booked | PASS | WA-91 `01` | TEST_API booking via Cal.com |
| 2 | Confirmation sent | PASS | WA-91 `02` | operator phone |
| 3 | 24h reminder sent once | PASS | WA-94 `03` | — |
| 4 | 2h reminder sent once | PASS (claim/complete path) | WA-94 `04` | — |
| 5 | Appointment cancelled | PASS | WA-92 `05` | Cal.com cancel |
| 6 | Old reminder jobs stopped | PASS (incl. job already in-flight) | WA-92 `06` | — |
| 7 | Appointment rescheduled | PASS (both event orders) | WA-93 `07` | Cal.com reschedule |
| 8 | New reminders created | PASS | WA-93 `08` | — |
| 9 | Consultation completed | PASS | manual: WA-30 webhook (curl below) | — |
| 10 | Follow-up sent | PASS (scheduled + dispatched) | after 9: make job due + WA-21 | — |
| 11 | Duplicate webhook | PASS | WA-91 `11`, WA-95 `11b` | Cal.com re-delivery |
| 12 | Invalid patient number | PASS | WA-95 `12` | — |
| 13 | Missing consent | PASS | WA-95 `13` | — |
| 14 | Patient opt-out | PASS (+START, ack in window) | WA-95 `14`, `14b` | reply STOP from operator phone |
| 15 | Expired API token | classifier PASS (190 → authentication, not retried, critical alert) | manual M1 | M1 with an expired TEST token |
| 16 | Rejected template | PASS (blocks; job retries until fixed, then dead) | — | set a template REJECTED in DB, run WA-94 |
| 17 | Network timeout | classifier PASS (timeout → uncertain, never auto-resent) | manual M2 | — |
| 18 | Database unavailable | — | manual M3 | — |
| 19 | Dispatcher restart | PASS (expired lease → uncertain / requeued) | WA-94 `19` (re-runs) + manual M4 | — |
| 20 | Out-of-order webhook | PASS (stale, terminal, old-uid after reschedule) | WA-93 `20`, WA-95 `20` | — |
| 21 | Concurrent dispatcher | PASS (sequential simulation) | `db/test/concurrency-test.ps1` on real Postgres | — |
| 22 | Uncertain acceptance | PASS (not resent; reconciled by status webhook) | WA-95 `22` | — |

## Manual procedures (L2, need your terminal)

**M1 Expired token** — create a second credential with an expired/invalid token, point WA-90's *Get Phone Number* node at it, execute. Expect API-1 FAIL with `authentication`, a `critical` row in `wa.admin_alerts`. Restore the node.

**M2 Network timeout** — in WA-02 set *Send to Meta (TEST sender)* timeout to `1` ms in TEST_API with an allow-listed number. Expect engine status `uncertain`, a `failed_jobs` row `uncertain_delivery`, and **no second send** on re-run. Restore 20000 ms. (Only with your approval: it can deliver one real test message.)

**M3 Database down** — `docker stop wa-postgres`, wait for WA-21 to fire (≤5 min), `docker start wa-postgres`. Expect: WA-21 error execution, no jobs lost, next run claims them (they were never claimed) or recovers leases.

**M4 n8n restart mid-batch** — make 25+ test jobs due, start WA-21, stop n8n while it runs, start n8n. Expect next run: `fn_recover_stale_claims` after 10 min lease → jobs `sent`/`dry_run` if logged, otherwise re-queued, `uncertain` if a send was in flight.

**Consultation completion (9)**:
```powershell
# issues a NEW pilot staff token (shown once; the previous one stops working)
$t = docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -Atc "SELECT wa.fn_platform_action('{""action"":""rotate_staff_token"",""clinic_slug"":""pilot-clinic""}') ->> 'staff_api_token'"
Invoke-RestMethod -Method Post http://localhost:5678/webhook/wa/staff/consultation-completed -Headers @{Authorization="Bearer $t"} -ContentType 'application/json' -Body '{"booking_uid":"<a test uid>","outcome":"completed","completed_by":"Reception"}'
```
Expected: `ok : True`, `changed : True`, `followup.scheduled : True`.

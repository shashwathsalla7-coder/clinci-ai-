# Clinic WhatsApp Automation (one clinic · n8n · PostgreSQL · Meta Cloud API · Cal.com)

> Public showcase copy. All phone numbers, IDs and clinic details are demo values; no keys, passwords or patient data are included.

Start with **MORNING_REPORT.md**, then **docs/RUNBOOK.md**.

```
MORNING_REPORT.md          what was built overnight, what is verified, what you need to do
PROJECT_STATUS.md          running project status (phases, blockers, tests, readiness)
db/
  001_schema.sql           13 core tables + supporting tables, indexes, FKs, constraints
  002_functions.sql        all business rules (booking state machine, engine gate, dispatcher, …)
  003_seed.sql             clinic, Dr Ravi / Dr Ram, Meta TEST sender, templates, settings, 1 test patient
  004_security.sql         least-privilege role wa_app for n8n
  test/run-db-tests.mjs    43 offline DB tests (PGlite)      test/concurrency-test.ps1  real-Postgres race test
workflows/WA-xx.json       20 importable n8n 2.46.x workflows (+ manifest.json)
tools/
  build-workflows.mjs      generates workflows/ from tools/workflow-src/
  validate-workflows.mjs   validates against your installed n8n node definitions
  test-code-nodes.mjs      56 unit tests for Code-node JavaScript
  deploy-workflows.mjs     imports into n8n via its API (dependency order, never activates)
templates/meta-templates.json   exact Meta template submissions (checked against the DB)
docker/dev                 Postgres for DEV (Docker Desktop)
docker/prod                n8n + Postgres + Caddy HTTPS + backups for the server
docs/                      RUNBOOK · META_SETUP · CALCOM_SETUP · TEST_PLAN · ARCHITECTURE · PRODUCTION_DEPLOYMENT
test-results/              outputs of the last offline test runs
```

## Workflow map

| Folder | Workflow | Trigger | Activate? |
|---|---|---|---|
| 00 - CORE | WA-00 Health Check | every 15 min, daily 03:30, GET /webhook/wa/health | yes |
| | WA-01 Event Router (Cal.com) | POST /webhook/wa/calcom | yes |
| | WA-02 Shared WhatsApp Message Engine | sub-workflow | no |
| | WA-03 Message Status Listener (Meta webhook) | GET+POST /webhook/wa/meta | yes |
| | WA-04 Global Error Handler | error workflow + sub-workflow | no |
| | WA-05 Inbound WhatsApp Handler | sub-workflow (from WA-03) | no |
| 01 - APPOINTMENT | WA-10 Confirmation · WA-11 Cancellation · WA-12 Rescheduling | sub-workflows (from WA-01) | no |
| 02 - REMINDER | WA-20 Reminder Job Scheduler | sub-workflow | no |
| | WA-21 Central Reminder Dispatcher | every 5 min | yes |
| 03 - FOLLOW-UP | WA-30 Consultation Completion | POST /webhook/wa/staff/consultation-completed | yes |
| | WA-31 Post-Visit Follow-up · WA-32 Feedback Request | sub-workflows | no |
| 04 - TESTING | WA-90 API Connectivity · WA-91…WA-95 test generators | manual | never |

> **Event Router note:** Cal.com sends one webhook per booking change, so WA-01 handles Cal.com directly. The Meta webhook (statuses + inbound) is WA-03, which forwards patient messages to WA-05.

Built by @shashwathsalla7-coder.

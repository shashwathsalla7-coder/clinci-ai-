# Production deployment (Phase 11)

Local Windows = **DEV** only. Production must be an always-on Linux server with a stable HTTPS domain.
A quick Cloudflare tunnel is **not** acceptable as the permanent webhook endpoint (its URL changes on restart).

## Environments

| | DEV | STAGING | PRODUCTION |
|---|---|---|---|
| Where | this PC (npx n8n + Docker Postgres) | server, `staging.` subdomain | server, real domains |
| n8n DB | SQLite (`~/.n8n`) | Postgres `n8n` | Postgres `n8n` |
| Clinic DB | `whatsapp_automation` in Docker | own volume | own volume |
| WhatsApp | DRY_RUN → TEST_API | TEST_API | LIVE (after approval) |
| Credentials | test token, dev Cal.com webhook | test token | system-user token, prod webhooks |
| Encryption key | in `~/.n8n/config` | own key | own key, backed up offline |

Never share credentials or databases between environments.

## Server (👤 you choose and pay; Claude prepares everything else)

- Ubuntu 24.04 LTS, 2 vCPU / 4 GB RAM / 40 GB SSD is plenty. Pick an India region (lower latency; check your data-residency obligations for patient data).
- DNS A records: `hooks.<domain>` and `automation.<domain>` → server IP.
- Firewall: allow 22 (your IP only), 80, 443. Nothing else.

## Steps

```bash
# on the server, as a sudo user
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER && newgrp docker
git clone <your private repo> clinic-wa   # or scp the project folder
cd clinic-wa/docker/prod
cp .env.example .env && chmod 600 .env && nano .env      # fill every value; secrets via: openssl rand -hex 32
docker run --rm caddy:2.10-alpine caddy hash-password --plaintext '<editor password>'   # → EDITOR_BASIC_HASH
docker compose up -d
docker compose ps        # expect postgres (healthy), n8n, caddy, backup all "Up"
```
Then inside psql (`docker compose exec postgres psql -U pg_admin -d whatsapp_automation`): `\password wa_owner`, `\password wa_app`, insert `wa.app_secrets` (RUNBOOK Step 6).

Move workflows: export from DEV (or re-run `tools/deploy-workflows.mjs` with `N8N_BASE_URL=https://automation.<domain>`), create PROD credentials fresh in the PROD editor, run WA-91…95 in DRY_RUN on PROD, then follow RUNBOOK Step 11 (activation order).

Update webhook URLs: Cal.com (both doctors) → `https://hooks.<domain>/webhook/wa/calcom`; Meta → `https://hooks.<domain>/webhook/wa/meta`.

## Backups and restore test

- `backup` service: daily `pg_dump` of **both** databases to `docker/prod/backups`, 14 days kept, every dump checked with `pg_restore --list`, and a weekly automatic restore into a scratch database.
- Copy `backups/` and the `.env` (encryption key!) off the server daily (e.g. `rclone` to your cloud storage).
- Restore drill (do it once before go-live, then quarterly):
```bash
docker compose exec postgres psql -U pg_admin -d postgres -c "CREATE DATABASE drill"
docker compose exec -T postgres pg_restore --no-owner -U pg_admin -d drill < backups/whatsapp_automation-<ts>.dump
docker compose exec postgres psql -U pg_admin -d drill -c "SELECT count(*) FROM wa.appointments"
docker compose exec postgres psql -U pg_admin -d postgres -c "DROP DATABASE drill"
```

## Monitoring

- Uptime monitor (e.g. UptimeRobot, free) on `https://hooks.<domain>/webhook/wa/health`: alert when `ok` is false or there is no response.
- WA-00 checks every 15 min and emails `admin_alert_email` through WA-04.
- n8n execution history keeps errors; successful runs aren't stored (privacy) and everything is pruned after 7 days.

## Redis / queue mode

Not needed: expected volume is tens of messages a day, and the dispatcher handles 300/hour sequentially. Re-evaluate above ~2,000 messages/day, or if webhook response times exceed a few seconds.

## Licensing (verify before go-live)

n8n is distributed under the **Sustainable Use License**: running it for your own clinic's internal business is permitted. Offering it as a paid service to *other* clinics (the future SaaS) generally needs an n8n commercial/Embed licence. Confirm the current terms at docs.n8n.io/sustainable-use-license before selling it.

#!/bin/sh
# Runs once on an empty volume. Creates the n8n role and the separate clinic database,
# then applies db/001..004 to whatsapp_automation.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname n8n <<SQL
CREATE ROLE ${N8N_DB_USER} LOGIN PASSWORD '${N8N_DB_PASSWORD}';
GRANT ALL ON SCHEMA public TO ${N8N_DB_USER};
ALTER DATABASE n8n OWNER TO ${N8N_DB_USER};
CREATE ROLE wa_owner LOGIN;
CREATE DATABASE whatsapp_automation OWNER wa_owner;
SQL
for f in 001_schema.sql 002_functions.sql 003_seed.sql 004_security.sql; do
  echo "applying $f"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname whatsapp_automation -c "SET ROLE wa_owner" -f "/wa-migrations/$f"
done
echo "Databases ready. Set passwords for wa_owner and wa_app with \\password inside psql."

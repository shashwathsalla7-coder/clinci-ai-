#!/bin/sh
# Daily logical backups of BOTH databases, kept KEEP_DAYS days, plus a weekly restore check.
set -eu
mkdir -p /backups
while true; do
  ts=$(date +%Y%m%d-%H%M)
  for db in n8n whatsapp_automation; do
    pg_dump --format=custom --no-owner --file="/backups/${db}-${ts}.dump" "$db"
    pg_restore --list "/backups/${db}-${ts}.dump" > /dev/null   # fails loudly if the dump is unreadable
    echo "$(date -Iseconds) backup ok: ${db}-${ts}.dump"
  done
  # Weekly (Sunday): restore the clinic DB into a scratch database and count rows.
  if [ "$(date +%u)" = "7" ]; then
    psql -d postgres -c "DROP DATABASE IF EXISTS restore_check" -c "CREATE DATABASE restore_check"
    pg_restore --no-owner --dbname=restore_check "/backups/whatsapp_automation-${ts}.dump"
    psql -d restore_check -Atc "SELECT 'restore check ok: ' || count(*) || ' appointments' FROM wa.appointments"
    psql -d postgres -c "DROP DATABASE restore_check"
  fi
  find /backups -name '*.dump' -mtime +"${KEEP_DAYS:-14}" -delete
  sleep 86400
done

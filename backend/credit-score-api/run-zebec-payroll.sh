#!/usr/bin/env bash
#
# Weekly Zebec payroll income reconciliation.
#
# Rebuilds credit_bureau.zebec_payroll_income from Hubble (crypto-stellar) and
# reloads this source's rows into credit_bureau.oss_bounty_events, which the
# credit-score-api reads as verified "Earned income" (raise-only, capped). See
# sql/zebec_payroll_reconcile.sql for the full logic and guards.
#
# WHY THIS EXISTS: the Zebec enrichment is a relational join (withdrawn stream ->
# its created event, for the token + employer guard), which is a poor fit for the
# live per-event indexer, so it runs as a scheduled BigQuery job here instead.
# Idempotent: each run fully rebuilds the audit table and replaces this source's
# oss_bounty_events rows (DELETE WHERE platform='zebec' then INSERT).
#
# REQUIREMENTS on the host (a BigQuery-credentialed box, e.g. lcrd-indexer):
#   - the `bq` CLI authenticated for project lucred-715bc. On a GCP VM the
#     attached service account (metadata ADC) is enough; it needs BigQuery Job
#     User + Data Editor on the credit_bureau dataset and read on crypto-stellar.
#   - if the host's gcloud/bq ships an old Python that chokes on PEP 604 unions
#     ("TypeError: unsupported operand type(s) for |"), point CLOUDSDK_PYTHON at a
#     3.11+ interpreter, e.g. CLOUDSDK_PYTHON=/usr/bin/python3.11 in the crontab.
#
# INSTALL (on the scorer host):
#   chmod +x run-zebec-payroll.sh
#   crontab -e   # then add (adjust the absolute path + log dir):
#
#   37 3 * * 0  /ABS/PATH/TO/backend/credit-score-api/run-zebec-payroll.sh >> /var/log/lcrd/zebec-payroll.log 2>&1
#
#   -> Sundays 03:37 UTC, ahead of the 04:07 batch-score distribution refresh and
#      clear of the loader cron's :00/:10 slots so the full-scan jobs don't collide.
#      Bump to daily ("37 3 * * *") if you want payroll fresher.
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SQL_FILE="$SCRIPT_DIR/sql/zebec_payroll_reconcile.sql"

export PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin"
BQ_BIN="${BQ_BIN:-bq}"
PROJECT="${BQ_PROJECT:-lucred-715bc}"

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

if ! command -v "$BQ_BIN" >/dev/null 2>&1; then
  echo "----- $(ts) zebec-payroll ABORT: bq not found (BQ_BIN='$BQ_BIN'). -----"
  exit 127
fi
if [ ! -f "$SQL_FILE" ]; then
  echo "----- $(ts) zebec-payroll ABORT: SQL not found at $SQL_FILE -----"
  exit 1
fi

echo "----- $(ts) zebec-payroll starting (project=$PROJECT) -----"
if "$BQ_BIN" query --project_id="$PROJECT" --use_legacy_sql=false --quiet < "$SQL_FILE"; then
  echo "----- $(ts) zebec-payroll OK -----"
else
  code=$?
  echo "----- $(ts) zebec-payroll FAILED (exit ${code}) -----"
  exit "${code}"
fi

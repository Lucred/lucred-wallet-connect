#!/usr/bin/env bash
#
# Weekly Zebec payroll income reconciliation (portable node variant).
#
# Runs run-zebec-payroll.js, which executes sql/zebec_payroll_reconcile.sql as one
# BigQuery script: rebuilds credit_bureau.zebec_payroll_income from Hubble and
# reloads this source's rows into credit_bureau.oss_bounty_events, read by the
# credit-score-api as verified "Earned income". Idempotent.
#
# WHY A JOB (not the live indexer): the enrichment is a relational join (a withdrawn
# stream -> its created event, for the token + employer guard), a poor fit for the
# per-event indexer, so it runs as a scheduled BigQuery job here instead.
#
# REQUIREMENTS on the host (a BigQuery-credentialed box):
#   - node >= 20.19 (or >= 22) reachable — @google-cloud/bigquery pulls in
#     @stellar/stellar-sdk's ESM-only transitive dep in some paths; new node avoids
#     ERR_REQUIRE_ESM. Point NODE_BIN at a good binary if the default is too old.
#   - this folder's deps installed (cd here && npm ci --omit=dev).
#   - BigQuery Application Default Credentials (gcloud auth application-default login,
#     GOOGLE_APPLICATION_CREDENTIALS, or a GCP VM's attached service-account metadata).
#     Needs BigQuery Job User + Data Editor on credit_bureau and read on crypto-stellar.
#
# On lcrd-indexer (no host node) the box uses the docker wrapper run-zebec-payroll-gcp.sh
# instead (throwaway node:22-alpine), mirroring run-batch-score-gcp.sh.
#
# INSTALL (on a scorer host with node):
#   chmod +x run-zebec-payroll.sh
#   crontab -e   # then add (adjust the absolute path + log dir):
#   37 3 * * 0  /ABS/PATH/TO/backend/credit-score-api/run-zebec-payroll.sh >> /var/log/lcrd/zebec-payroll.log 2>&1
#   -> Sundays 03:37 UTC, ahead of the 04:07 batch-score refresh and clear of loader slots.
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
export PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin"
NODE_BIN="${NODE_BIN:-node}"
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "----- $(ts) zebec-payroll ABORT: node not found (NODE_BIN='$NODE_BIN'). -----"; exit 127
fi

echo "----- $(ts) zebec-payroll starting (cwd=$SCRIPT_DIR, node=$("$NODE_BIN" -v)) -----"
if "$NODE_BIN" run-zebec-payroll.js; then
  echo "----- $(ts) zebec-payroll OK -----"
else
  code=$?; echo "----- $(ts) zebec-payroll FAILED (exit ${code}) -----"; exit "${code}"
fi

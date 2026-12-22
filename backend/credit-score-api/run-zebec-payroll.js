// Zebec payroll income reconciliation runner.
//
// Executes sql/zebec_payroll_reconcile.sql as a single BigQuery script: rebuilds
// credit_bureau.zebec_payroll_income from Hubble (crypto-stellar) and reloads this
// source's rows into credit_bureau.oss_bounty_events, which the credit-score-api
// reads as verified "Earned income". See the SQL file for the full logic + guards.
//
// Uses the ambient BigQuery Application Default Credentials (on a GCP VM, the
// attached service-account metadata ADC — no key file). Idempotent, so overlapping
// or repeated runs are safe. Wrapped by run-zebec-payroll.sh (portable) and, on
// lcrd-indexer, by run-zebec-payroll-gcp.sh (throwaway node:22-alpine container).
const fs = require("fs");
const path = require("path");
const { BigQuery } = require("@google-cloud/bigquery");

const PROJECT = process.env.BQ_PROJECT || "lucred-715bc";
const SQL_FILE = path.join(__dirname, "sql", "zebec_payroll_reconcile.sql");

async function main() {
  const sql = fs.readFileSync(SQL_FILE, "utf8");
  const bq = new BigQuery({ projectId: PROJECT });
  const ts = () => new Date().toISOString();
  console.log(`----- ${ts()} zebec-payroll starting (project=${PROJECT}) -----`);

  // Run the whole multi-statement script as one job.
  const [job] = await bq.createQueryJob({ query: sql, useLegacySql: false });
  await job.getQueryResults();

  // Report what landed, so the cron log is self-verifying.
  const [rows] = await bq.query({
    query:
      "SELECT assetCode, COUNT(*) AS payouts, COUNT(DISTINCT receiver) AS employees " +
      "FROM `credit_bureau.oss_bounty_events` WHERE platform = 'zebec' " +
      "GROUP BY assetCode ORDER BY payouts DESC",
  });
  for (const r of rows) {
    console.log(`  ${r.assetCode}: ${r.payouts} payouts, ${r.employees} employees`);
  }
  console.log(`----- ${ts()} zebec-payroll OK -----`);
}

main().catch((err) => {
  console.error(`----- ${new Date().toISOString()} zebec-payroll FAILED: ${err && err.message} -----`);
  process.exit(1);
});

-- Zebec payroll income reconciliation (BigQuery against Hubble).
-- Produces one guarded income row per stream_withdrawn_event, enriched with the
-- token (from the stream's created event) and screened for self-dealing, then
-- feeds those rows into credit_bureau.oss_bounty_events — the canonical earned-
-- income table read by the credit-score-api's fetchOssContribution ->
-- compositeScore -> "Earned income" blend (raise-only, capped). The audit table
-- credit_bureau.zebec_payroll_income keeps the enriched rows (incl. the employer
-- in counterpartyAddress) for investigation. Fully rebuilt each run => idempotent.
--
-- Run weekly on the scorer host via run-zebec-payroll.sh (see that file).
-- Income event = stream_withdrawn_event (realized pay pulled by the employee).
-- Guards: dedup created per stream_id; employer != employee; employer funds >= 2
-- distinct employees (anti-Sybil); token allowlist {USDC 7dp, EURAU 6dp, EURC 7dp}.

DECLARE zebec_contracts ARRAY<STRING> DEFAULT [
  'CBGU4YF7RZR2JRYQ6YXYJCROX47FJ3GFRWQSJJEEF5NAWU2OO3NUSZIW',  -- primary (live 2026-06-25)
  'CCU4XSIH2U4P3F42HW5DUIOCKFMMMSGAAKC4I4NSEIXUU2BPPWHMSHJX'   -- newer   (live 2026-11-24)
];

CREATE OR REPLACE TABLE `credit_bureau.zebec_payroll_income` AS
WITH base AS (
  SELECT
    contract_id, transaction_hash, ledger_sequence, closed_at,
    JSON_VALUE(topics_decoded, "$[0].symbol")  AS evt,
    JSON_VALUE(topics_decoded, "$[1].address") AS t1_addr,
    JSON_VALUE(topics_decoded, "$[2].address") AS t2_addr,
    JSON_VALUE(topics_decoded, "$[2].bytes")   AS t2_bytes,
    JSON_VALUE(topics_decoded, "$[3].bytes")   AS t3_bytes,
    data_decoded
  FROM `crypto-stellar.crypto_stellar.history_contract_events`
  WHERE contract_id IN UNNEST(zebec_contracts)
    AND type_string = "ContractEventTypeContract"
    AND in_successful_contract_call = true
    AND operation_id IS NULL
),
-- Deduped stream registry: employer, employee, token per stream_id (earliest create wins).
created AS (
  SELECT contract_id, t3_bytes AS stream_id,
         t1_addr AS employer, t2_addr AS employee,
         (SELECT JSON_VALUE(m, "$.val.address") FROM UNNEST(JSON_QUERY_ARRAY(data_decoded, "$.map")) m
            WHERE JSON_VALUE(m, "$.key.symbol") = "token") AS token
  FROM base
  WHERE evt = "stream_created_event"
  QUALIFY ROW_NUMBER() OVER (PARTITION BY contract_id, t3_bytes ORDER BY closed_at ASC) = 1
),
-- Anti-Sybil: genuine employers fund >= 2 distinct employees. Single-pair
-- shells (incl. any future self-funded ring) are dropped.
employer_fanout AS (
  SELECT contract_id, employer, COUNT(DISTINCT employee) AS n_employees
  FROM created GROUP BY contract_id, employer
),
withdrawn AS (
  SELECT contract_id, transaction_hash, ledger_sequence, closed_at,
         t1_addr AS withdrawer, t2_bytes AS stream_id,
         CAST((SELECT JSON_VALUE(m, "$.val.i64") FROM UNNEST(JSON_QUERY_ARRAY(data_decoded, "$.map")) m
                 WHERE JSON_VALUE(m, "$.key.symbol") = "amount") AS INT64) AS raw_amount
  FROM base
  WHERE evt = "stream_withdrawn_event"
),
tokens AS (
  SELECT * FROM UNNEST([
    STRUCT('CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75' AS token, 'USDC'  AS asset_code, 7 AS decimals),
    STRUCT('CB44W727WSLHPXJ47A6DHF5D34RKWSOZAMEDXO3CF5TEEEQ2ZX4V3VRI',       'EURAU',        6),
    STRUCT('CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV',       'EURC',         7)
  ])
)
SELECT
  w.ledger_sequence                               AS ledgerSequence,
  w.transaction_hash                              AS transactionHash,
  w.closed_at                                     AS blockCloseTime,
  'zebec'                                         AS protocolName,
  'payroll'                                       AS category,
  w.contract_id                                   AS contractId,
  w.withdrawer                                    AS userAddress,
  'claim'                                         AS eventType,
  SAFE_DIVIDE(w.raw_amount, POW(10, t.decimals))  AS amount,
  c.token                                         AS assetContractId,
  t.asset_code                                    AS assetCode,
  CAST(NULL AS STRING)                            AS assetOutContractId,
  CAST(NULL AS STRING)                            AS assetOutCode,
  CAST(NULL AS FLOAT64)                           AS amountOut,
  c.employer                                      AS counterpartyAddress,
  CAST(NULL AS FLOAT64)                           AS poolShareTokensAfter,
  CAST(NULL AS FLOAT64)                           AS collateralRatioAfter
FROM withdrawn w
JOIN created c            ON w.contract_id = c.contract_id AND w.stream_id = c.stream_id
JOIN employer_fanout f   ON c.contract_id = f.contract_id AND c.employer = f.employer
JOIN tokens t            ON c.token = t.token
WHERE c.employer != c.employee        -- no self-deals
  AND f.n_employees >= 2              -- employer fan-out guard
  AND w.raw_amount > 0;

-- Feed the earned-income blend: map the guarded payroll rows into the canonical
-- oss_bounty_events table (read by fetchOssContribution -> compositeScore ->
-- the earned_income pill). Idempotent: drop this source's rows, then reinsert.
DELETE FROM `credit_bureau.oss_bounty_events` WHERE platform = 'zebec';

INSERT INTO `credit_bureau.oss_bounty_events`
  (escrowContract, milestoneIndex, receiver, platform, platformName, incomeType, weight,
   amount, platformFeeBps, assetCode, assetContractId, engagementId, title,
   ledgerSequence, transactionHash, blockCloseTime)
SELECT
  contractId                                                                            AS escrowContract,
  ROW_NUMBER() OVER (PARTITION BY userAddress ORDER BY blockCloseTime, transactionHash) AS milestoneIndex,
  userAddress                                                                           AS receiver,
  'zebec'                                                                                AS platform,
  'Zebec Payroll'                                                                        AS platformName,
  'payroll'                                                                              AS incomeType,   -- full weight (not event_grant)
  1.0                                                                                    AS weight,
  amount                                                                                 AS amount,        -- token units; reader prices via asset_prices
  0                                                                                      AS platformFeeBps,-- withdrawn amount is already net to the employee
  assetCode                                                                              AS assetCode,
  assetContractId                                                                        AS assetContractId,
  CAST(NULL AS STRING)                                                                   AS engagementId,  -- no GitHub identity for payroll
  'Zebec payroll stream'                                                                 AS title,
  ledgerSequence                                                                         AS ledgerSequence,
  transactionHash                                                                        AS transactionHash,
  blockCloseTime                                                                         AS blockCloseTime
FROM `credit_bureau.zebec_payroll_income`;

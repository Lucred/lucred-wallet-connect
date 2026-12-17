// Auto-disburser ops loop for the Stage-B collateral line.
//
// disburser.js is the PURE decision (price-match → sign a FUND attestation). This module is the moving
// parts around it: find the Open (deposited-but-unfunded) loans on-chain, ask the engine to price each,
// run the decision, and submit the treasury-signed `disburse(loan_id, seq, expiry, signature)` for every
// loan whose stored terms the engine agrees with. A forged-cheap-apr (or oversized) loan gets no
// signature and is never submitted — its collateral stays recoverable by the borrower via `withdraw`.
//
// The core `runDisburserOnce` is injectable (no network/keys baked in) so it unit-tests without a chain;
// `createDisburser` wires the real Soroban reads, the /collateral/quote pricing, and tx submission.
const {
  rpc, Contract, TransactionBuilder, Networks, Keypair, nativeToScVal, scValToNative,
} = require("@stellar/stellar-sdk");
const att = require("./attestation");
const { planDisbursements } = require("./disburser");
const onchain = require("./collateral-onchain");
const { getCollateralRegistry, settleNetwork } = require("./collateral-registry");

// ---- pure core (tested) ----------------------------------------------------------------------------
// loadOpenLoans() -> [{ loanId, borrower, collateralToken, collateralAmount, principal, aprBps, lastSeq }]
// buildVerdict(loan) -> { aprBps, maxPrincipalStroops } | null   (async: price + size the loan)
// submitDisburse(fund) -> { ok, tx?, error? }                    (async: treasury-signed disburse)
// Returns { planned, submitted:[...], rejected:[...] } and never throws on a single bad loan.
async function runDisburserOnce({ loadOpenLoans, buildVerdict, submitDisburse, engineKey, nowSec, ttlSec = 300 }) {
  const loans = (await loadOpenLoans()) || [];
  // Price/size every loan up front (async), then hand the decision a synchronous lookup — this keeps
  // planDisbursements pure and lets one wallet's read failure reject only its own loan.
  const verdicts = new Map();
  for (const loan of loans) {
    try {
      verdicts.set(loan.loanId, await buildVerdict(loan));
    } catch (e) {
      verdicts.set(loan.loanId, null);
      console.error("disburser: verdict failed for " + loan.loanId + ":", e && e.message);
    }
  }
  const { fund, reject } = planDisbursements({
    loans,
    assess: (loan) => (verdicts.has(loan.loanId) ? verdicts.get(loan.loanId) : null),
    engineKey,
    nowSec,
    ttlSec,
  });
  const submitted = [];
  for (const f of fund) {
    try {
      const r = await submitDisburse(f);
      submitted.push({ loanId: f.loanId, principal: f.principal, aprBps: f.aprBps, ...r });
    } catch (e) {
      submitted.push({ loanId: f.loanId, ok: false, error: String((e && e.message) || e) });
    }
  }
  return { planned: fund.length, submitted, rejected: reject };
}

// ---- real network wiring ---------------------------------------------------------------------------
const TESTNET_RPC = process.env.TESTNET_RPC_URL || "https://soroban-testnet.stellar.org";

// Enumerate loan ids from the escrow's `deposit` events, then read each and keep the Open (unfunded)
// ones — these are exactly the loans awaiting disbursement. Mirrors the frontend's event discovery.
async function enumerateOpenLoans(server, escrowId, lookbackLedgers = 100_000) {
  const latest = await server.getLatestLedger();
  const startLedger = Math.max(1, latest.sequence - lookbackLedgers);
  const ids = new Set();
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await server.getEvents({
      startLedger: cursor ? undefined : startLedger,
      cursor,
      filters: [{ type: "contract", contractIds: [escrowId] }],
      limit: 100,
    });
    for (const ev of res.events || []) {
      let topic0;
      try { topic0 = scValToNative(ev.topic[0]); } catch { continue; }
      if (topic0 !== "deposit") continue;
      try {
        const val = scValToNative(ev.value);
        const id = Array.isArray(val) ? val[0] : null; // deposit value = [loan_id, collateral, principal]
        if (id) ids.add(Buffer.from(id).toString("hex"));
      } catch { /* skip undecodable */ }
    }
    cursor = res.cursor;
    if (!res.events || res.events.length < 100) break;
  }
  const open = [];
  for (const id of ids) {
    const loan = await onchain.readEscrowLoan(id, escrowId);
    if (loan && loan.status === "Open") open.push(loan);
  }
  return open;
}

// Build the engine's verdict for one loan: the authoritative apr (from our own /collateral/quote, the
// single pricing source the frontend also uses) and the largest principal the collateral supports.
// The draw gate lives HERE: `registry` is the SETTLE-network registry, so a loan whose collateral is
// only in the quote registry (e.g. mainnet USDY while the escrow is testnet) has no entry → no verdict
// → no FUND signature → it can never be funded. This never trusts a drawable flag from a quote
// response; it decides straight from the settle registry, which is the single source of truth.
function makeVerdictBuilder({ apiBaseUrl, registry = getCollateralRegistry(settleNetwork()) }) {
  return async function buildVerdict(loan) {
    const reg = registry[loan.collateralToken];
    if (!reg) return null; // unknown / not-drawable-on-settle-network collateral → don't fund
    const url = `${apiBaseUrl.replace(/\/$/, "")}/collateral/quote?wallet=${encodeURIComponent(loan.borrower)}&token=${encodeURIComponent(loan.collateralToken)}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const q = await res.json();
    const aprBps = Math.round(Number(q && q.aprBps));
    if (!Number.isFinite(aprBps) || aprBps <= 0) return null;
    const valueStroops = await onchain.collateralValueStroops(loan.collateralToken, loan.collateralAmount, reg);
    if (valueStroops == null) return null;
    const advanceBps = BigInt(reg.advanceBps || 0);
    const maxPrincipalStroops = (BigInt(valueStroops) * advanceBps) / 10_000n;
    return { aprBps, maxPrincipalStroops };
  };
}

// Submit the treasury-signed disburse. The treasury G-account is the tx source, which satisfies the
// contract's treasury.require_auth(); the engine's FUND signature rides in as the `signature` argument.
function makeSubmitter({ server, treasuryKp, escrowId }) {
  return async function submitDisburse(f) {
    const account = await server.getAccount(treasuryKp.publicKey());
    const op = new Contract(escrowId).call(
      "disburse",
      nativeToScVal(Buffer.from(f.loanId, "hex"), { type: "bytes" }),      // loan_id: BytesN<32>
      nativeToScVal(BigInt(f.seq), { type: "u64" }),                       // seq
      nativeToScVal(BigInt(f.expiry), { type: "u64" }),                    // expiry
      nativeToScVal(Buffer.from(f.signature, "hex"), { type: "bytes" })    // signature: BytesN<64>
    );
    let tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: Networks.TESTNET })
      .addOperation(op).setTimeout(60).build();
    tx = await server.prepareTransaction(tx); // simulate + assemble footprint; throws on a rejected disburse
    tx.sign(treasuryKp);
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new Error("sendTransaction failed: " + JSON.stringify(sent.errorResult || sent));
    // Poll to completion so a run reports real funded/failed, not just "submitted".
    let got = await server.getTransaction(sent.hash);
    for (let i = 0; i < 15 && got.status === "NOT_FOUND"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      got = await server.getTransaction(sent.hash);
    }
    return { ok: got.status === "SUCCESS", tx: sent.hash, status: got.status };
  };
}

// Compose a disburser bound to real keys + network. engineSeed MUST be the seed whose public key the
// escrow was initialized with (initialize(engine_key=...)); treasurySecret MUST be the escrow's treasury.
function createDisburser({
  apiBaseUrl = process.env.CREDIT_SCORE_API_URL || "http://localhost:" + (process.env.PORT || 8080),
  treasurySecret = process.env.TREASURY_SECRET,
  engineSeed = process.env.ENGINE_SEED,
  escrowId = onchain.ESCROW,
  rpcUrl = TESTNET_RPC,
  lookbackLedgers,
  ttlSec = 300,
} = {}) {
  if (!treasurySecret) throw new Error("TREASURY_SECRET is required to submit disbursements");
  if (!engineSeed) throw new Error("ENGINE_SEED is required to sign FUND attestations");
  const server = new rpc.Server(rpcUrl);
  const treasuryKp = Keypair.fromSecret(treasurySecret);
  const engineKey = att.engineKeyFromSeed(engineSeed);
  const buildVerdict = makeVerdictBuilder({ apiBaseUrl });
  const submitDisburse = makeSubmitter({ server, treasuryKp, escrowId });
  const loadOpenLoans = () => enumerateOpenLoans(server, escrowId, lookbackLedgers);
  return {
    escrowId,
    treasury: treasuryKp.publicKey(),
    enginePublicKey: att.publicKeyRaw(engineKey).toString("hex"),
    runOnce: () => runDisburserOnce({ loadOpenLoans, buildVerdict, submitDisburse, engineKey, nowSec: Math.floor(Date.now() / 1000), ttlSec }),
  };
}

module.exports = { runDisburserOnce, enumerateOpenLoans, makeVerdictBuilder, makeSubmitter, createDisburser };

// ---- CLI: run once, or loop on an interval (DISBURSER_INTERVAL_SEC) ---------------------------------
if (require.main === module) {
  const intervalSec = Number(process.env.DISBURSER_INTERVAL_SEC || 0);
  const d = createDisburser();
  console.log(`disburser: escrow=${d.escrowId} treasury=${d.treasury} engine=${d.enginePublicKey.slice(0, 16)}…`);
  const tick = async () => {
    try {
      const r = await d.runOnce();
      console.log(new Date().toISOString(), "funded:", r.submitted.filter((s) => s.ok).length,
        "planned:", r.planned, "rejected:", r.rejected.length);
      for (const s of r.submitted) console.log("  ", s.ok ? "✓" : "✗", s.loanId.slice(0, 12), s.tx || s.error || s.status);
      for (const rj of r.rejected) console.log("   skip", rj.loanId.slice(0, 12), rj.reason);
    } catch (e) {
      console.error("disburser tick error:", e && e.message);
    }
  };
  tick().then(() => {
    if (intervalSec > 0) setInterval(tick, intervalSec * 1000);
    else process.exit(0);
  });
}

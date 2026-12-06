// Auto-disburser decision logic for dfToken-backed USDC loans (Stage B).
//
// A borrower opens a loan by calling the escrow's `deposit` with terms (principal, apr_bps) that the
// contract stores UNVERIFIED — they're just a client claim. No USDC moves at that step. Funding is a
// second, treasury-signed `disburse` call that the contract now also gates on a fresh ENGINE signature
// over the loan's funded terms (principal + apr_bps). This module is that engine: for each Open loan it
// independently re-prices the line from the wallet's own score/cycles and the collateral's class, and
// signs a FUND attestation ONLY if the stored terms match what it would have priced. A borrower who
// forged a cheap apr_bps (or an oversized principal) at deposit gets no signature, so `disburse` can't
// fund them — their collateral stays recoverable via `withdraw`.
//
// Pure/injectable (like monitor.js): the caller supplies the Open loans, an `assess` function that
// re-prices one loan, the engine key, and the clock. The actual on-chain submission of the resulting
// disburse calls is a separate, side-effectful step (ops) — this returns a plan.
const att = require("./attestation");

// Decide each loan. `assess(loan)` returns the engine's independent verdict:
//   { aprBps, maxPrincipalStroops }  — the apr it would price, and the largest principal it would allow
//   null                             — can't price right now (score/collateral read failed) → skip
//
// loan: { loanId, borrower, principal (stroops, number|bigint|string), aprBps, lastSeq }
//
// Returns { fund: [...signed disburse args], reject: [...{loanId, reason, ...}] }. Never throws on a
// single bad loan — a thrown assess is caught and that loan is rejected, so one wallet can't stall the run.
function planDisbursements({ loans, assess, engineKey, nowSec, ttlSec = 300 }) {
  const fund = [];
  const reject = [];
  for (const loan of loans || []) {
    let verdict;
    try {
      verdict = assess(loan);
    } catch (e) {
      reject.push({ loanId: loan.loanId, reason: "assess_error", detail: String(e && e.message || e) });
      continue;
    }
    if (!verdict || verdict.aprBps == null) {
      reject.push({ loanId: loan.loanId, reason: "price_unavailable" });
      continue;
    }
    const storedApr = Number(loan.aprBps);
    const principal = BigInt(loan.principal);
    // The rate must match EXACTLY — both sides round Math.round(apr*10000) over the same inputs, so an
    // honest deposit is exact. A forged-cheap (or anything-but-exact) apr is refused funding.
    if (storedApr !== verdict.aprBps) {
      reject.push({ loanId: loan.loanId, reason: "apr_mismatch", storedAprBps: storedApr, engineAprBps: verdict.aprBps });
      continue;
    }
    // Principal is signed too, so bind it to a sane ceiling: a borrower can't pledge dust and draw a
    // fortune at the right rate. maxPrincipalStroops is advance-rate × on-chain collateral value.
    if (verdict.maxPrincipalStroops != null && principal > BigInt(verdict.maxPrincipalStroops)) {
      reject.push({
        loanId: loan.loanId,
        reason: "principal_exceeds_advance",
        principal: principal.toString(),
        maxPrincipalStroops: String(verdict.maxPrincipalStroops),
      });
      continue;
    }
    const seq = Number(loan.lastSeq || 0) + 1;
    const expiry = nowSec + ttlSec;
    const signature = att.sign(
      { loanId: loan.loanId, kind: "fund", seq, expiry, amount: principal.toString(), aprBps: verdict.aprBps },
      engineKey
    );
    fund.push({
      loanId: loan.loanId,
      seq,
      expiry,
      aprBps: verdict.aprBps,
      principal: principal.toString(),
      signature: signature.toString("hex"), // 64-byte ed25519, hex — ready for the disburse() call
    });
  }
  return { fund, reject };
}

module.exports = { planDisbursements };

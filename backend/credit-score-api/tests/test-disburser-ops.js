const assert = require("assert");
const att = require("../attestation");
const { runDisburserOnce } = require("../disburser-ops");

const engineKey = att.engineKeyFromSeed("07".repeat(32));
const enginePub = att.publicKeyRaw(engineKey);
const NOW = 1_700_000_000;
const lid = (b) => b.toString(16).padStart(2, "0").repeat(32);

(async () => {
// A loan the engine agrees with: stored apr 1200, and the verdict prices 1200 within a 1000-stroop cap.
const okLoan = { loanId: lid(1), borrower: "GOK", collateralToken: "T", collateralAmount: 1000n, principal: 600n, aprBps: 1200, lastSeq: 0 };
// A loan with a forged-cheap apr the engine will refuse (prices 1200, loan says 100).
const forgedLoan = { loanId: lid(2), borrower: "GBAD", collateralToken: "T", collateralAmount: 1000n, principal: 600n, aprBps: 100, lastSeq: 0 };

// 1. Happy path: the matching loan is priced, signed, submitted; the forged one is never submitted.
{
  const submittedCalls = [];
  const res = await runDisburserOnce({
    loadOpenLoans: async () => [okLoan, forgedLoan],
    buildVerdict: async () => ({ aprBps: 1200, maxPrincipalStroops: 1000n }),
    submitDisburse: async (f) => { submittedCalls.push(f); return { ok: true, tx: "hash_" + f.loanId.slice(0, 4) }; },
    engineKey,
    nowSec: NOW,
  });
  assert.strictEqual(res.planned, 1, "only the matching loan is planned");
  assert.strictEqual(submittedCalls.length, 1, "only one disburse submitted");
  assert.strictEqual(submittedCalls[0].loanId, okLoan.loanId);
  assert.strictEqual(res.submitted[0].ok, true);
  assert.strictEqual(res.rejected.length, 1, "the forged loan is rejected, not submitted");
  assert.strictEqual(res.rejected[0].reason, "apr_mismatch");

  // The signature the runner would submit must verify as a FUND attestation over the real terms.
  const f = submittedCalls[0];
  const ok = att.verify(
    { loanId: f.loanId, kind: "fund", seq: f.seq, expiry: f.expiry, amount: f.principal, aprBps: f.aprBps },
    Buffer.from(f.signature, "hex"),
    enginePub
  );
  assert.strictEqual(ok, true, "submitted FUND signature verifies against the engine key");
}

// 2. A verdict that can't be built (price read failed) rejects that loan and submits nothing.
{
  let submits = 0;
  const res = await runDisburserOnce({
    loadOpenLoans: async () => [okLoan],
    buildVerdict: async () => null,
    submitDisburse: async () => { submits++; return { ok: true }; },
    engineKey, nowSec: NOW,
  });
  assert.strictEqual(res.planned, 0);
  assert.strictEqual(submits, 0, "no submit when the engine can't price the wallet");
  assert.strictEqual(res.rejected[0].reason, "price_unavailable");
}

// 3. A throwing buildVerdict for one loan rejects only it; the other still funds.
{
  const res = await runDisburserOnce({
    loadOpenLoans: async () => [okLoan, { ...okLoan, loanId: lid(3), borrower: "GX" }],
    buildVerdict: async (loan) => { if (loan.borrower === "GOK") throw new Error("rpc down"); return { aprBps: 1200, maxPrincipalStroops: 1000n }; },
    submitDisburse: async () => ({ ok: true }),
    engineKey, nowSec: NOW,
  });
  assert.strictEqual(res.planned, 1, "the healthy loan still funds");
  assert.ok(res.rejected.some((r) => r.loanId === lid(1) && r.reason === "price_unavailable"), "the throwing loan is rejected");
}

// 4. A submit failure is captured per-loan and doesn't abort the run.
{
  const res = await runDisburserOnce({
    loadOpenLoans: async () => [okLoan],
    buildVerdict: async () => ({ aprBps: 1200, maxPrincipalStroops: 1000n }),
    submitDisburse: async () => { throw new Error("tx rejected"); },
    engineKey, nowSec: NOW,
  });
  assert.strictEqual(res.planned, 1);
  assert.strictEqual(res.submitted[0].ok, false);
  assert.strictEqual(res.submitted[0].error, "tx rejected");
}

// 5. No Open loans → a clean, empty run.
{
  const res = await runDisburserOnce({
    loadOpenLoans: async () => [],
    buildVerdict: async () => ({ aprBps: 1200, maxPrincipalStroops: 1000n }),
    submitDisburse: async () => ({ ok: true }),
    engineKey, nowSec: NOW,
  });
  assert.deepStrictEqual({ planned: res.planned, submitted: res.submitted.length, rejected: res.rejected.length }, { planned: 0, submitted: 0, rejected: 0 });
}

console.log("all disburser-ops assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });

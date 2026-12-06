const assert = require("assert");
const att = require("../attestation");
const { planDisbursements } = require("../disburser");

// Deterministic engine key for the test (same seed the contract tests use).
const engineKey = att.engineKeyFromSeed("07".repeat(32));
const enginePub = att.publicKeyRaw(engineKey);
const NOW = 1_700_000_000;
const TTL = 300;
const lid = (b) => b.toString(16).padStart(2, "0").repeat(32);

// Engine's independent verdict for each loan: it would price 1200 bps and allow up to 1000 stroops.
const assessOk = () => ({ aprBps: 1200, maxPrincipalStroops: 1000 });

// 1. A loan whose stored terms match the engine's price gets a signed FUND attestation that VERIFIES
//    against the engine public key over the exact (loanId, fund, seq, expiry, principal, aprBps) bytes.
{
  const loans = [{ loanId: lid(1), borrower: "G...", principal: 600, aprBps: 1200, lastSeq: 0 }];
  const { fund, reject } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW, ttlSec: TTL });
  assert.strictEqual(reject.length, 0, "no rejects for a matching loan");
  assert.strictEqual(fund.length, 1, "one fundable loan");
  const f = fund[0];
  assert.strictEqual(f.seq, 1, "seq = lastSeq + 1");
  assert.strictEqual(f.expiry, NOW + TTL, "expiry = now + ttl");
  assert.strictEqual(f.aprBps, 1200);
  assert.strictEqual(f.principal, "600");
  const ok = att.verify(
    { loanId: f.loanId, kind: "fund", seq: f.seq, expiry: f.expiry, amount: f.principal, aprBps: f.aprBps },
    Buffer.from(f.signature, "hex"),
    enginePub
  );
  assert.strictEqual(ok, true, "signed FUND attestation verifies against the engine key");
}

// 2. A forged-cheap apr_bps (borrower wrote 100 bps at deposit; engine prices 1200) is REFUSED funding.
{
  const loans = [{ loanId: lid(2), principal: 600, aprBps: 100, lastSeq: 0 }];
  const { fund, reject } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW });
  assert.strictEqual(fund.length, 0, "forged apr is never funded");
  assert.strictEqual(reject[0].reason, "apr_mismatch");
  assert.strictEqual(reject[0].storedAprBps, 100);
  assert.strictEqual(reject[0].engineAprBps, 1200);
}

// 2b. Even an apr off by a single bp is refused — the match is exact, not tolerance-based.
{
  const loans = [{ loanId: lid(3), principal: 600, aprBps: 1199, lastSeq: 0 }];
  const { fund, reject } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW });
  assert.strictEqual(fund.length, 0);
  assert.strictEqual(reject[0].reason, "apr_mismatch");
}

// 3. Correct apr but an oversized principal (dust collateral, fortune drawn) is refused.
{
  const loans = [{ loanId: lid(4), principal: 5000, aprBps: 1200, lastSeq: 0 }];
  const { fund, reject } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW });
  assert.strictEqual(fund.length, 0, "principal over the advance ceiling is refused");
  assert.strictEqual(reject[0].reason, "principal_exceeds_advance");
}

// 4. Principal exactly at the ceiling is allowed (boundary).
{
  const loans = [{ loanId: lid(5), principal: 1000, aprBps: 1200, lastSeq: 0 }];
  const { fund } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW });
  assert.strictEqual(fund.length, 1, "principal == maxPrincipal is fundable");
}

// 5. Engine can't price the wallet right now (score/collateral read failed) → skip, don't fund.
{
  const loans = [{ loanId: lid(6), principal: 600, aprBps: 1200, lastSeq: 0 }];
  const { fund, reject } = planDisbursements({ loans, assess: () => null, engineKey, nowSec: NOW });
  assert.strictEqual(fund.length, 0);
  assert.strictEqual(reject[0].reason, "price_unavailable");
}

// 6. A throwing assess for one loan rejects only that loan; the run continues for the others.
{
  const loans = [
    { loanId: lid(7), principal: 600, aprBps: 1200, lastSeq: 0 },
    { loanId: lid(8), principal: 600, aprBps: 1200, lastSeq: 0 },
  ];
  let n = 0;
  const assess = () => { n++; if (n === 1) throw new Error("rpc down"); return assessOk(); };
  const { fund, reject } = planDisbursements({ loans, assess, engineKey, nowSec: NOW });
  assert.strictEqual(reject.length, 1, "the throwing loan is rejected");
  assert.strictEqual(reject[0].reason, "assess_error");
  assert.strictEqual(fund.length, 1, "the other loan still funds");
}

// 7. seq follows the loan's on-chain lastSeq (a re-attested loan advances the replay counter).
{
  const loans = [{ loanId: lid(9), principal: 600, aprBps: 1200, lastSeq: 4 }];
  const { fund } = planDisbursements({ loans, assess: assessOk, engineKey, nowSec: NOW });
  assert.strictEqual(fund[0].seq, 5, "seq = lastSeq + 1");
}

// 8. bigint principals (as the chain returns them) are handled without precision loss.
{
  const big = "90000000000"; // 9,000 USDC in stroops
  const loans = [{ loanId: lid(10), principal: big, aprBps: 1200, lastSeq: 0 }];
  const { fund } = planDisbursements({
    loans,
    assess: () => ({ aprBps: 1200, maxPrincipalStroops: "90000000000" }),
    engineKey,
    nowSec: NOW,
  });
  assert.strictEqual(fund[0].principal, big, "principal round-trips exactly");
  const ok = att.verify(
    { loanId: fund[0].loanId, kind: "fund", seq: 1, expiry: NOW + TTL, amount: big, aprBps: 1200 },
    Buffer.from(fund[0].signature, "hex"),
    enginePub
  );
  assert.strictEqual(ok, true, "large-principal FUND attestation verifies");
}

console.log("all disburser assertions passed");

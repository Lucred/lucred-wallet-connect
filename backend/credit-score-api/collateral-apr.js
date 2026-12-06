// Score-variable collateral APR — the SERVER-SIDE source of truth for the dfToken/collateral credit
// line (the borrow-on-collateral page, src/collateral.ts). The engine prices the line here and signs a
// FUND attestation over the result (see disburser.js + attestation.js); the contract then funds only a
// loan whose on-chain apr_bps matches this number. The frontend's own copy of this math (collateral.ts)
// is therefore ONLY an indicative preview — the binding rate is whatever this module computes and signs.
//
// Keep these constants byte-for-byte in sync with src/collateral.ts. The two are intentionally
// duplicated (TS build vs. Node runtime can't share a module cleanly here); the server is authoritative,
// so a drift just makes an honest borrower's deposit fail to fund (apr mismatch), never an underpriced
// loan. The parity is covered by tests/test-collateral-apr.js.
const APR_BY_CLASS = { stable: 0.14, stableFx: 0.145, rwa: 0.16, major: 0.165, incentive: 0.175, curated: 0.185 };
const SCORE_APR_WEIGHT = 0.35;   // share of the score premium that feeds collateral APR (light — collateral protects)
const SCORE_PREMIUM_MAX = 0.10;  // max raw score premium (at score 0), before the weight
const SCORE_EXCELLENT = 90;      // score at/above which the premium is 0 (class rate is the floor)
const CYCLE_APR_DISCOUNT = 0.004; // APR cut per completed borrow→repay cycle (0.4%)
const CYCLE_DISCOUNT_CAP = 5;    // cycles counted toward the discount (max −2.0%)
const COLLATERAL_APR_FLOOR = 0.06; // never price a collateral line below 6% APR

const clamp01 = (x) => Math.min(1, Math.max(0, x));

// Fractional APR. score null (API couldn't score the wallet) → indicative class rate, matching the
// frontend's pre-connect behavior. Mirrors collateralApr() in src/collateral.ts exactly.
function collateralApr(cls, score, cycles = 0) {
  const classRate = APR_BY_CLASS[cls] != null ? APR_BY_CLASS[cls] : 0.14;
  if (score == null) return classRate;
  const sp = clamp01((SCORE_EXCELLENT - score) / SCORE_EXCELLENT) * SCORE_PREMIUM_MAX;
  const discount = Math.min(cycles, CYCLE_DISCOUNT_CAP) * CYCLE_APR_DISCOUNT;
  return Math.max(COLLATERAL_APR_FLOOR, classRate + SCORE_APR_WEIGHT * sp - discount);
}

// Integer basis points — the exact value bound into the FUND attestation and stored on-chain as apr_bps.
// Uses the SAME Math.round(x * 10000) the frontend applies, so an honest deposit matches byte-for-byte.
function collateralAprBps(cls, score, cycles = 0) {
  return Math.round(collateralApr(cls, score, cycles) * 10000);
}

module.exports = {
  collateralApr,
  collateralAprBps,
  APR_BY_CLASS,
  SCORE_APR_WEIGHT,
  SCORE_PREMIUM_MAX,
  SCORE_EXCELLENT,
  CYCLE_APR_DISCOUNT,
  CYCLE_DISCOUNT_CAP,
  COLLATERAL_APR_FLOOR,
};

const assert = require("assert");
const { collateralAprBps, collateralApr, APR_BY_CLASS } = require("../collateral-apr");

// Parity matrix — these expected basis points are the output of the SHARED score-variable APR formula
// (constants duplicated in src/collateral.ts `collateralApr`). If this module ever drifts from the
// frontend, an honest borrower's deposited apr_bps would stop matching the engine's signed rate and the
// loan would fail to fund — so this table is the contract between the two copies. (Values also match the
// effective-rate table reviewed for #9 Phase 1.)
const CASES = [
  ["stable", 100, 0, 1400],
  ["stable", 90, 0, 1400], // premium is 0 at/above score 90 → class floor
  ["stable", 70, 0, 1478],
  ["stable", 50, 0, 1556],
  ["stable", 0, 0, 1750], // new wallet (score 0) → max premium
  ["stable", 50, 3, 1436], // 3 completed cycles shave 1.2%
  ["stable", 90, 5, 1200], // top score + full cycle discount → 12% (above the 6% floor)
  ["stable", 70, 5, 1278],
  ["rwa", 90, 0, 1600],
  ["rwa", 50, 0, 1756],
  ["rwa", 0, 0, 1950],
  ["rwa", 90, 5, 1400],
  ["curated", 0, 0, 2200],
  ["stable", null, 0, 1400], // null score → indicative class rate (pre-connect/unscored)
];
for (const [cls, score, cycles, expected] of CASES) {
  assert.strictEqual(
    collateralAprBps(cls, score, cycles),
    expected,
    `collateralAprBps(${cls}, ${score}, ${cycles}) should be ${expected}`
  );
}

// Rounding must be Math.round(apr*10000) — the SAME op the frontend applies before passing apr_bps into
// deposit — so the two produce identical integers.
assert.strictEqual(collateralAprBps("stable", 70, 0), Math.round(collateralApr("stable", 70, 0) * 10000));

// Floor holds: no class/score/cycle combination can price below 6% (600 bps).
for (const cls of Object.keys(APR_BY_CLASS)) {
  for (let score = 0; score <= 100; score += 5) {
    for (let cycles = 0; cycles <= 10; cycles++) {
      assert.ok(collateralAprBps(cls, score, cycles) >= 600, `floor violated at ${cls}/${score}/${cycles}`);
    }
  }
}

// Monotonicity sanity: a lower score never prices cheaper; more cycles never price dearer.
assert.ok(collateralAprBps("rwa", 40, 0) > collateralAprBps("rwa", 80, 0), "lower score costs more");
assert.ok(collateralAprBps("rwa", 40, 2) < collateralAprBps("rwa", 40, 0), "cycles discount applies");

// Unknown class falls back to the base 14% (1400) — never throws, never underprices to 0.
assert.strictEqual(collateralAprBps("nonsense", 100, 0), 1400);

console.log("all collateral-apr assertions passed");

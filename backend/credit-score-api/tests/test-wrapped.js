const assert = require("assert");
const { buildWrapped, labelProtocol, labelCategory } = require("../wrapped");

// A representative aggregate row as BigQuery returns it (ints as numbers, timestamp as {value},
// APPROX_TOP_COUNT as [{value,count}] including the NULL bucket from non-year rows).
const agg = {
  firstSeen: { value: "2024-03-09T10:00:00Z" },
  totalEvents: 412,
  eventsThisYear: 180,
  protocolsAllTime: 7,
  protocolsThisYear: 5,
  activeDaysThisYear: 44,
  repaymentsThisYear: 4,
  topProtocols: [
    { value: "blend", count: 90 },
    { value: null, count: 232 }, // the NULL bucket (events outside @year) — must be dropped
    { value: "aquarius", count: 40 },
    { value: "sushi_stellar", count: 30 },
  ],
  topCategories: [
    { value: "lending", count: 110 },
    { value: "amm_liquidity", count: 60 },
    { value: null, count: 232 },
  ],
  // Real BigQuery shape: the NULL bucket (all non-@year rows) is the highest-count entry and must be
  // dropped, with the true busiest month then picked by count. The query asks for 13 slots precisely so
  // the NULL bucket can't crowd out the real months (asking for 1 returned only NULL -> null in prod).
  busiestMonth: [
    { value: null, count: 232 }, // NULL bucket dominates — must be dropped, not chosen
    { value: "2026-05", count: 40 },
    { value: "2026-03", count: 51 }, // true busiest (highest real month)
    { value: "2026-02", count: 33 },
  ],
};
const score = { wallet: "GWALLET", score: 78, tier: "A", path: "lending", classic: { ageYears: 2.6 } };

const w = buildWrapped(score, agg, 2026);

// Core fields pass through.
assert.strictEqual(w.wallet, "GWALLET");
assert.strictEqual(w.year, 2026);
assert.strictEqual(w.score, 78);
assert.strictEqual(w.tier, "A");
assert.strictEqual(w.verified, false, "server never marks a card verified; the client does after signing");
assert.strictEqual(w.onStellarSince, "2024-03-09T10:00:00.000Z");
assert.strictEqual(w.walletAgeYears, 2.6, "prefers the classic account age");

// Totals.
assert.strictEqual(w.totals.thisYear, 180);
assert.strictEqual(w.totals.allTime, 412);
assert.strictEqual(w.totals.activeDays, 44);
assert.strictEqual(w.totals.protocols, 5);
assert.strictEqual(w.totals.protocolsAllTime, 7);
assert.strictEqual(w.repayments, 4);

// Top protocols: NULL bucket dropped, sorted by count desc, labelled.
assert.strictEqual(w.topProtocols.length, 3, "the NULL bucket must be dropped");
assert.strictEqual(w.topProtocols[0].name, "blend");
assert.strictEqual(w.topProtocols[0].label, "Blend");
assert.strictEqual(w.topProtocols[0].count, 90);
assert.ok(!w.topProtocols.some((p) => p.name == null), "no null protocol entries");

// Categories labelled + NULL dropped.
assert.strictEqual(w.categories[0].label, "Lending");
assert.ok(!w.categories.some((c) => c.name == null));

// Busiest month resolves to a name: NULL bucket dropped, highest real month chosen (not the NULL bucket,
// and not merely the first array element).
assert.strictEqual(w.busiestMonth.month, "2026-03");
assert.strictEqual(w.busiestMonth.label, "March");
assert.strictEqual(w.busiestMonth.count, 51);

// Headline + blurbs are present and non-empty.
assert.strictEqual(w.headline, "Top-tier on-chain credit", "tier A gets the top headline");
assert.ok(Array.isArray(w.blurbs) && w.blurbs.length >= 3, "several shareable blurbs");
assert.ok(w.blurbs.some((b) => b.includes("Blend")), "names the top protocol");

// Label fallbacks: unknown protocol/category title-cases gracefully.
assert.strictEqual(labelProtocol("some_new_proto"), "Some New Proto");
assert.strictEqual(labelCategory("weird_cat"), "Weird Cat");

// No-history / empty wallet: builds without throwing, zeros out, derives age from nothing.
const empty = buildWrapped({ wallet: "GEMPTY", score: 0, tier: "C", path: "no-history" }, {}, 2026);
assert.strictEqual(empty.score, 0);
assert.strictEqual(empty.tier, "C");
assert.strictEqual(empty.totals.thisYear, 0);
assert.strictEqual(empty.topProtocols.length, 0);
assert.strictEqual(empty.onStellarSince, null);
assert.strictEqual(empty.busiestMonth, null);
assert.strictEqual(empty.walletAgeYears, null);
assert.ok(typeof empty.headline === "string" && empty.headline.length > 0);

// Wallet age falls back to firstSeen when there's no classic age.
const noClassic = buildWrapped({ wallet: "GX", score: 30, tier: "C" }, { firstSeen: { value: "2025-12-18T00:00:00Z" }, eventsThisYear: 5 }, 2026);
assert.ok(noClassic.walletAgeYears >= 0.9 && noClassic.walletAgeYears <= 1.2, "age derived from firstSeen (~1yr)");

console.log("all wrapped assertions passed");

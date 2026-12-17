#!/usr/bin/env node
// Demo/verification: value a MAINNET wallet's Ondo USDY holding and run the collateral engine's
// USDC-advance quote against it — the off-chain (quote) half of RWA-SBLOC on mainnet. USDY-first.
//
//   node scripts/usdy-quote.js <G_WALLET> [score]
//
// This is the mainnet analogue of scripts/cetes-testnet-quote.js. It reproduces exactly what the
// production portfolio service would compute for the USDY token (balance from Horizon, NAV from the
// live-NAV feed, clawback from the trustline flag, class "rwa" via the "verified" price source), then
// runs the SAME engine quote (collateral-engine.js) against the mainnet collateral registry. NO funds
// move and nothing is locked on-chain — this is the valuation/underwriting step only; the on-chain
// draw (escrow allowlist + treasury disbursement) rides on the mainnet escrow deployment.
//
// Why it mirrors production rather than calling portfolioService directly: the service pulls its price
// map from BigQuery + the live-NAV override at runtime; here we fetch the same inputs standalone so the
// demo is self-contained and verifiable (same pattern as the CETES testnet script).
const { quote } = require("../collateral-engine");
const { getQuoteRegistry, getCollateralRegistry, settleNetwork } = require("../collateral-registry");

const HORIZON = process.env.HORIZON_URL || "https://horizon.stellar.org";
const USDY_ISSUER = "GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6";
const USDY_SAC = "CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP";
// Same live-NAV source as the server (index.js LIVE_RWA_PRICE_IDS). USDY accrues yield, so NAV > $1
// and rises — never price it at par. Override with USDY_NAV_USD for an offline/pinned run.
const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price?ids=ondo-us-dollar-yield&vs_currencies=usd";

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(9000), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status + " from " + url);
  return r.json();
}

async function navUsd() {
  const override = Number(process.env.USDY_NAV_USD);
  if (override > 0) return override;
  const j = await fetchJson(COINGECKO_URL);
  const p = j && j["ondo-us-dollar-yield"] && Number(j["ondo-us-dollar-yield"].usd);
  if (!(p > 0)) throw new Error("no USDY NAV in live feed");
  return p;
}

// Read the wallet's USDY trustline from Horizon: balance + whether the balance is clawback-enabled.
async function readUsdyTrustline(wallet) {
  const acct = await fetchJson(HORIZON + "/accounts/" + encodeURIComponent(wallet));
  const line = (acct.balances || []).find(
    (b) => b.asset_code === "USDY" && b.asset_issuer === USDY_ISSUER
  );
  if (!line) return null;
  return { balance: Number(line.balance), clawback: line.is_clawback_enabled === true };
}

(async () => {
  const wallet = process.argv[2];
  const scoreVal = Number(process.argv[3] || 70);
  if (!wallet || wallet[0] !== "G") {
    console.error("usage: node scripts/usdy-quote.js <G_WALLET> [score]");
    process.exit(1);
  }

  const [line, nav] = await Promise.all([readUsdyTrustline(wallet), navUsd()]);
  if (!line || !(line.balance > 0)) {
    console.log(JSON.stringify({ wallet, eligible: false, reason: "No USDY holding found for this wallet on mainnet." }, null, 2));
    return;
  }

  // Reproduce the production portfolio token shape for USDY (portfolio.js): priceSource "verified" so
  // classify() lands it in the `rwa` class; clawback carried through so buildCollateral applies the
  // 0.50 factor → effective lendable = market × (1 − 0.25) × 0.50 = 37.5%.
  const usdValue = Math.round(line.balance * nav * 100) / 100;
  const portfolio = {
    wallet,
    tokens: [{
      kind: "token",
      code: "USDY",
      issuer: USDY_ISSUER,
      contractId: USDY_SAC,
      balance: line.balance,
      usdPrice: nav,
      usdValue,
      transferable: true,
      priceSource: "verified",
      ...(line.clawback && { clawback: true }),
    }],
    positions: [],
  };

  const score = {
    wallet,
    score: scoreVal,
    tier: scoreVal >= 67 ? "A" : "B",
    path: "lending",
    components: [{ key: "tenure", points: 15, max: 15 }],
  };

  // Value against the QUOTE registry (sees mainnet USDY); tag drawability against the SETTLE registry
  // (testnet today). Expect quoteOnly:true until the escrow is on mainnet. Set COLLATERAL_NETWORK=mainnet
  // to simulate post-launch (USDY becomes drawable).
  const quoteReg = getQuoteRegistry();
  const settleReg = getCollateralRegistry(settleNetwork());
  const q = quote({ portfolio, score, structure: "open_ended" }, undefined, quoteReg, settleReg);
  console.log(JSON.stringify({ navUsd: nav, settleNetwork: settleNetwork(), portfolio, quote: q }, null, 2));
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });

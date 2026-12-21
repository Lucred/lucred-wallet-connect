// LCRD Wrapped — a shareable, year-in-review summary of a wallet's on-chain credit footprint.
//
// Pure/injectable (like collateral-engine.js): buildWrapped() takes the already-computed score object
// (from computeWalletScore) plus a single BigQuery aggregate row, and shapes the share card payload.
// No network, no secrets, no I/O — so it unit-tests without a chain or BigQuery. The /wrapped endpoint
// in index.js runs the query and calls this.
//
// Privacy by design: this surfaces COUNTS, protocols, tiers and dates — never the raw USD balances and
// never anything the user didn't already make public on-chain. Share links use an OPAQUE encrypted
// token (encodeShare/decodeShare) so a shared URL never carries the address; the shared view redacts
// the full address even from the JSON, leaving only a shortened form for the card.
const crypto = require("crypto");

// protocolName (snake_case, as stored in credit_events_normalized) -> display label for the card.
const PROTOCOL_LABELS = {
  blend: "Blend", blnt: "BLNT", aquarius: "Aquarius", soroswap: "Soroswap",
  sushi_stellar: "Sushi", phoenix_defi_hub: "Phoenix", stellar_defi_hub: "Stellar DeFi Hub",
  defindex: "DeFindex", gami_upshift: "Upshift", sentora: "Sentora", xoxno_lending: "XOXNO",
  ondo_usdy: "Ondo USDY", etherfuse: "Etherfuse", spiko: "Spiko", wisdomtree: "WisdomTree",
  franklin_templeton_benji: "Franklin Templeton", huma_finance: "Huma", peridot: "Peridot",
  defa_invoicemate: "DEFA", k2_lend: "K2 Lend", vaquita: "Vaquita", alula: "Alula",
  slender: "Slender", spectra: "Spectra", templar: "Templar", untangled_rwa: "Untangled",
  normal: "Normal", fundable: "Fundable", lcrd: "LCRD", whalehub: "WhaleHub",
};

// Maps the stored event categories (see credit_events_normalized) to friendly card labels. Several raw
// categories fold into one label on purpose (all amm_* → "Liquidity"/"Swaps"); topList() merges them.
const CATEGORY_LABELS = {
  // lending
  lending: "Lending", lending_pool: "Lending", lending_backstop: "Lending",
  lending_debt: "Lending", lending_pool_factory: "Lending",
  // liquidity vs swaps (both are AMM)
  amm_liquidity: "Liquidity", amm_pool: "Liquidity", amm_pair: "Liquidity", amm_factory: "Liquidity", liquidity: "Liquidity",
  amm_router: "Swaps", swap: "Swaps", swaps: "Swaps",
  // yield / vaults
  yield_savings: "Yield", yield_derivatives: "Yield", yield_vault: "Vaults", vault: "Vaults", vaults: "Vaults",
  // rwa
  rwa: "RWAs", rwa_treasury: "RWAs", rwa_trade_finance: "RWAs", rwa_credit: "RWAs", rwa_lending: "RWAs",
  // misc
  wrapped_asset: "Wrapped assets", perps: "Perps", perpetuals: "Perps", staking: "Staking",
  rewards: "Rewards", bridge: "Bridge", income: "Income", mass_distribution: "Airdrops",
};

const MONTHS = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

const titleCase = (s) => String(s || "")
  .split(/[_\s]+/).filter(Boolean)
  .map((w) => w[0].toUpperCase() + w.slice(1))
  .join(" ");

const labelProtocol = (name) => PROTOCOL_LABELS[name] || titleCase(name);
const labelCategory = (name) => CATEGORY_LABELS[name] || titleCase(name);

const shortAddr = (w) => (typeof w === "string" && w.length > 12) ? `${w.slice(0, 4)}…${w.slice(-4)}` : (w || null);

// --- Opaque share tokens (stateless, no DB) --------------------------------------------------------
// A share link is an AES-256-GCM token of { wallet, year }, keyed by WRAPPED_SHARE_SECRET. The token is
// opaque: a recipient can't read the address from the URL, and tampering fails the auth tag. No storage,
// so nothing to grow or leak; the key must be a stable server secret in production (a per-process
// fallback would break links across restarts / multiple instances).
let _warnedNoSecret = false;
function shareKey() {
  const secret = process.env.WRAPPED_SHARE_SECRET;
  if (!secret && !_warnedNoSecret) {
    console.warn("WRAPPED_SHARE_SECRET is not set — using an INSECURE dev key for Wrapped share links. Set it in production.");
    _warnedNoSecret = true;
  }
  return crypto.createHash("sha256").update(secret || "lcrd-wrapped-dev-insecure-key").digest(); // 32 bytes
}

function encodeShare(wallet, year) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", shareKey(), iv);
  const pt = Buffer.from(JSON.stringify({ w: wallet, y: Number(year) || null }), "utf8");
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
}

// Returns { wallet, year } or null on any garbage/tampered/wrong-key token.
function decodeShare(token) {
  try {
    const buf = Buffer.from(String(token || ""), "base64url");
    if (buf.length < 28) return null; // 12 iv + 16 tag + >=1 ct
    const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), ct = buf.subarray(28);
    const d = crypto.createDecipheriv("aes-256-gcm", shareKey(), iv);
    d.setAuthTag(tag);
    const o = JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString("utf8"));
    if (!o || typeof o.w !== "string") return null;
    return { wallet: o.w, year: o.y || null };
  } catch {
    return null;
  }
}

// BigQuery hands back ints as numbers or {value}, timestamps as {value: ISO}, APPROX_TOP_COUNT as
// [{value, count}]. Coerce defensively so the shape is stable whatever the client lib returns.
const num = (v) => {
  if (v == null) return 0;
  if (typeof v === "object" && "value" in v) return Number(v.value) || 0;
  return Number(v) || 0;
};
const tsISO = (v) => {
  if (!v) return null;
  const s = typeof v === "object" && "value" in v ? v.value : v;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
// Normalize an APPROX_TOP_COUNT array to [{name,label,count}], dropping the NULL bucket (non-year rows)
// and anything empty, MERGING entries that share a display label (e.g. amm_liquidity + amm_pool both ->
// "Liquidity"), then sorting by count desc and capping. name is the top raw value within a merged label.
function topList(arr, labelFn, cap) {
  const raw = (Array.isArray(arr) ? arr : [])
    .map((e) => ({ value: e && (e.value ?? e.name), count: num(e && e.count) }))
    .filter((e) => e.value != null && e.value !== "" && e.count > 0);
  const byLabel = new Map();
  for (const e of raw) {
    const label = labelFn(e.value);
    const cur = byLabel.get(label);
    if (cur) { cur.count += e.count; if (e.count > cur.topCount) { cur.name = e.value; cur.topCount = e.count; } }
    else byLabel.set(label, { name: e.value, label, count: e.count, topCount: e.count });
  }
  return [...byLabel.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, cap)
    .map(({ name, label, count }) => ({ name, label, count }));
}

// Build the LCRD Wrapped payload. `score` is a computeWalletScore() result; `agg` is one aggregate row;
// `year` is the review year. Returns a flat, render-ready object (no secrets).
function buildWrapped(score, agg, year) {
  const a = agg || {};
  const s = score || {};
  const firstSeen = tsISO(a.firstSeen);
  const nowYear = new Date().getUTCFullYear();
  const yr = Number.isFinite(Number(year)) ? Number(year) : nowYear;

  // Wallet age: prefer the classic-account age (real account-creation date) when scoring found it,
  // else derive from the first indexed DeFi event.
  const classicAge = s.classic && Number(s.classic.ageYears);
  let walletAgeYears = Number.isFinite(classicAge) && classicAge > 0 ? Math.round(classicAge * 10) / 10 : null;
  if (walletAgeYears == null && firstSeen) {
    walletAgeYears = Math.round(((Date.now() - new Date(firstSeen).getTime()) / (365.25 * 86400000)) * 10) / 10;
  }

  const topProtocols = topList(a.topProtocols, labelProtocol, 5);
  const categories = topList(a.topCategories, labelCategory, 6);
  const busiest = topList(a.busiestMonth, (v) => v, 1)[0] || null; // value is "YYYY-MM"
  let busiestMonth = null;
  if (busiest && /^\d{4}-\d{2}$/.test(busiest.name)) {
    const mi = Number(busiest.name.slice(5, 7)) - 1;
    busiestMonth = { month: busiest.name, label: MONTHS[mi] || busiest.name, count: busiest.count };
  }

  const totals = {
    thisYear: num(a.eventsThisYear),
    allTime: num(a.totalEvents),
    activeDays: num(a.activeDaysThisYear),
    protocols: num(a.protocolsThisYear),
    protocolsAllTime: num(a.protocolsAllTime),
  };
  const repayments = num(a.repaymentsThisYear);
  const scoreVal = Math.round(Number(s.score) || 0);
  const tier = s.tier || "C";

  return {
    wallet: s.wallet || null,
    walletShort: shortAddr(s.wallet), // always safe to show/share; the share view redacts `wallet` to this
    year: yr,
    generatedAt: new Date().toISOString(),
    verified: false, // set true by the client only after a successful ownership signature (sign-to-claim)
    score: scoreVal,
    tier,
    path: s.path || null,
    onStellarSince: firstSeen,
    walletAgeYears,
    totals,
    topProtocols,
    categories,
    busiestMonth,
    repayments,
    headline: headline({ scoreVal, tier, totals, repayments, walletAgeYears, topProtocols }),
    blurbs: blurbs({ yr, totals, repayments, busiestMonth, topProtocols, categories, walletAgeYears }),
  };
}

// The big one-liner at the top of the card — pick the most flattering true thing.
function headline({ scoreVal, tier, totals, repayments, walletAgeYears, topProtocols }) {
  if (tier === "A") return "Top-tier on-chain credit";
  if (repayments >= 3) return "Proven borrower — and it shows";
  if (totals.protocols >= 5) return "A true Stellar DeFi power user";
  if (walletAgeYears != null && walletAgeYears >= 2) return "A Stellar OG";
  if (totals.thisYear >= 50) return "You showed up all year";
  if (topProtocols.length) return "Building credit, on-chain";
  return "Your on-chain year on Stellar";
}

// A few shareable stat lines (client renders whichever fit the card).
function blurbs({ yr, totals, repayments, busiestMonth, topProtocols, categories, walletAgeYears }) {
  const out = [];
  if (totals.thisYear > 0) out.push(`${totals.thisYear.toLocaleString("en-US")} on-chain actions in ${yr}`);
  if (totals.protocols > 0) out.push(`${totals.protocols} Stellar protocol${totals.protocols === 1 ? "" : "s"} used`);
  if (topProtocols[0]) out.push(`Most active on ${topProtocols[0].label}`);
  if (totals.activeDays > 0) out.push(`Active on ${totals.activeDays} day${totals.activeDays === 1 ? "" : "s"}`);
  if (busiestMonth) out.push(`Busiest in ${busiestMonth.label}`);
  if (repayments > 0) out.push(`${repayments} loan repayment${repayments === 1 ? "" : "s"} on-chain`);
  if (categories[0]) out.push(`Mostly ${categories[0].label.toLowerCase()}`);
  if (walletAgeYears != null && walletAgeYears >= 1) out.push(`${walletAgeYears} year${walletAgeYears >= 2 ? "s" : ""} on Stellar`);
  return out;
}

module.exports = { buildWrapped, encodeShare, decodeShare, shortAddr, PROTOCOL_LABELS, CATEGORY_LABELS, labelProtocol, labelCategory };

// Supported-collateral registry — the curated vault / LP / vault share-tokens LCRD accepts as
// COLLATERAL for a USDC credit line, keyed by the SHARE-TOKEN contract (the thing a wallet actually
// holds). This is deliberately SEPARATE from the indexer's "discover every vault" list: the indexer
// enumerates all DeFindex factory vaults for SCORING; this is the risk-approved subset accepted as
// collateral, each with its own sizing (advance rate) and liquidation params.
//
// Network-scoped: the mechanism is identical on testnet and mainnet — only the entries differ. Ship
// testnet now; fill in `mainnet` at launch (same shape) and set COLLATERAL_NETWORK=mainnet. Nothing
// else changes.
//
// Each entry (keyed by the contract id the wallet actually holds — a vault share-token, or the
// token's own SAC for a directly-held asset):
//   protocol           "defindex" | "aquarius" | "soroswap" | "blend" | "etherfuse" | ...
//   kind               "vault" | "amm_lp" | "lending"  (share-token collateral, valued via positions)
//                      | "asset" | "token"             (directly-held collateral, valued via tokens)
//   label, symbol      display name + ticker for the UI
//   underlyingClass    a key in POLICY.collateralClasses (drives the haircut): stable|stableFx|rwa|major|incentive|curated
//   advanceBps         max loan as a share of market value (e.g. 7500 = 75%)
//   liquidationLtvBps  LTV at which the position is liquidatable (e.g. 9200 = 92%)
//   priceSource        "underlying" (vault's get_asset_amounts_per_shares + PRICED_TOKENS) | "par"
//                      | "etherfuse" (etherfuse.js: public lookup price × live FX, for RWA bonds)
//   clawback           true = issuer can claw back the balance → applies POLICY.clawbackFactor (0.50)
//   issuer, decimals   (asset kind) the classic issuer G-address + token decimals, for verification
//   enabled            false = kept in the list for reference but not accepted as collateral

const REGISTRIES = {
  testnet: {
    // The DeFindex USDC vault wired to the testnet pool (over mock USDC CDXDVJLA…35ZJ).
    CCMJ4NKHFHD26Z3OIXIU2MNY3IZZJK2HAIDQI5HECYOE27RXORBB6HKA: {
      protocol: "defindex",
      kind: "vault",
      label: "DeFindex USDC Vault",
      symbol: "dfUSDC",
      underlyingClass: "stable",
      advanceBps: 7500,
      liquidationLtvBps: 9200,
      priceSource: "underlying",
      enabled: true,
    },
    // Mock dfToken from the Stage-B collateral-escrow testnet setup. It's a plain mock token (no
    // on-chain vault read), so it's priced at par ($1/token) rather than via get_asset_amounts_per_shares.
    // Already on the escrow contract's own on-chain asset allowlist; its faucet drips it with test USDC,
    // so testers can actually get it and pledge it end-to-end.
    CDCW5LKOFURA3H2FN7UQNVDLHO6NGUWDZKJRKAITHFLRYG2KBSJCM6UI: {
      protocol: "defindex",
      kind: "vault",
      label: "Test dfToken",
      symbol: "dfTEST",
      underlyingClass: "stable",
      advanceBps: 7000,
      liquidationLtvBps: 9000,
      priceSource: "par",
      parUsd: 1,
      faucet: "CB5LTMEKUKMSTRBC4CMML5YAHBCPHIDTPZ6F6INKX56FS6XA73C4Y7S3",
      escrow: "CBABSQ52EBBLIJPTYQRGT7FGZ57ILU4BFFXFWGHFRUOOPQNOYEDLJ7V4",
      enabled: true,
    },
    // Etherfuse CETES — first RWA collateral on testnet, a tokenized Mexican CETES T-bill issued by
    // the Etherfuse SANDBOX (issuer home_domain sand.etherfuse.com). Unlike the entries above it is a
    // classic-asset SAC held DIRECTLY in the wallet (kind "asset"), not a vault share token, so the
    // engine values it via tokenCollateral + the `rwa` haircut class. Freely transferable (issuer
    // auth_required=false) so the escrow can custody it, but clawback + auth_revocable are enabled, so
    // it carries the 0.50 clawback factor (clawback:true) and conservative advance/liquidation bands.
    // USD price is NOT from asset_prices: it comes from etherfuse.js (public /lookup/stablebonds price
    // in MXN × live MXN→USD FX). Obtained via the Etherfuse sandbox onramp, not a mint. SAC id derived
    // from CETES:GC3CW7…UPS4 on Test SDF Network and verified on testnet (num_contracts 47).
    CC72F57YTPX76HAA64JQOEGHQAPSADQWSY5DWVBR66JINPFDLNCQYHIC: {
      protocol: "etherfuse",
      kind: "asset",
      label: "Etherfuse CETES (tokenized MXN T-bill)",
      symbol: "CETES",
      underlyingClass: "rwa",
      advanceBps: 6000,
      liquidationLtvBps: 8500,
      priceSource: "etherfuse",
      clawback: true,
      issuer: "GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4",
      decimals: 7,
      enabled: true,
    },
    // Add more as they are deployed + risk-approved on testnet, same shape.
  },

  // Seeded at mainnet launch, after risk sign-off, with real vault/LP share-token contract ids.
  // Same entry shape as testnet above.
  mainnet: {
    // Ondo USDY — first mainnet RWA collateral: a yield-bearing tokenized short US-Treasury wrapper,
    // the largest freely-transferable RWA on Stellar (~$535M, ~4.1k holders indexed). Held DIRECTLY in
    // the wallet as a classic-asset SAC (kind "asset"), so the engine values it via tokenCollateral +
    // the `rwa` haircut class, exactly like testnet CETES. Verified on mainnet Horizon: issuer
    // GAJMPX5N…DAZ6, auth_required=false (freely transferable, so the escrow can custody it), but
    // auth_revocable=true + auth_clawback_enabled=true → clawback:true applies POLICY.clawbackFactor
    // (0.50), so effective lendable = market × (1 − 0.25 rwa haircut) × 0.50 = 37.5% (same shape as
    // CETES). SAC id derived from USDY:GAJMPX5N… on PUBLIC and matches portfolio.js PRICED_TOKENS.
    // USD price is NAV (yield-bearing, > $1 and rising) — NOT a $1 peg: served by the live-NAV override
    // in index.js (LIVE_RWA_PRICE_IDS: "ondo-us-dollar-yield"), with any asset_prices row as fallback.
    // NOTE: this enables the off-chain QUOTE (valuation) against real mainnet holders. The on-chain
    // DRAW (escrow allowlist of the USDY SAC + treasury USDC disbursement) rides on the mainnet
    // escrow/pool deployment and is intentionally not gated here.
    CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP: {
      protocol: "ondo",
      kind: "asset",
      label: "Ondo USDY (tokenized US T-bill yield)",
      symbol: "USDY",
      underlyingClass: "rwa",
      advanceBps: 6500,          // ceiling; clawback makes the 37.5% lendable value the binding cap
      liquidationLtvBps: 8800,
      priceSource: "asset_prices", // live-NAV override in index.js keeps it fresh; asset_prices is fallback
      clawback: true,
      issuer: "GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6",
      decimals: 7,
      enabled: true,
    },
  },
};

// --- Two network scopes ---------------------------------------------------------------------------
// There are TWO networks in play, and they are not the same today:
//
//   SETTLE network — where the on-chain DRAW happens (escrow custody + treasury USDC disburse +
//     engine FUND attestation). This is testnet right now. Governs what can actually be funded.
//   QUOTE  network — what the off-chain VALUATION can see. Holdings are read from mainnet Horizon
//     and scores from the mainnet bureau, so the quote can honestly value mainnet assets (e.g. USDY)
//     even while settlement is still on testnet.
//
// A single global flag can't express "quote on mainnet, settle on testnet", so we keep them separate.
// The quote registry is a SUPERSET of the settle registry; anything in the quote registry but not the
// settle registry is "quote-only" (drawable:false) until settlement catches up. The draw is gated by
// the settle registry alone (see isDrawable + disburser-ops makeVerdictBuilder), never by the quote.

// The SETTLE network. Defaults to testnet (where we are today); flip to "mainnet" via env at launch.
// Read lazily so tests/ops can override process.env before a call.
function settleNetwork() {
  return process.env.COLLATERAL_NETWORK || process.env.STELLAR_NETWORK || process.env.NETWORK || "testnet";
}
// Back-compat alias: existing callers that mean "the settle network" keep working unchanged.
const activeNetwork = settleNetwork;

function getCollateralRegistry(network = settleNetwork()) {
  return REGISTRIES[network] || {};
}

// The QUOTE registry: everything valuation can see = the settle-network entries (always quotable AND
// drawable) PLUS the mainnet entries (quotable now, drawable once settlement is on mainnet). On a
// mainnet settle network this collapses to just the mainnet registry. Keys never collide (testnet
// contract ids vs mainnet SACs); if they ever did, the mainnet entry wins, which is correct for value.
function getQuoteRegistry() {
  return { ...getCollateralRegistry(settleNetwork()), ...(REGISTRIES.mainnet || {}) };
}

// The DRAW gate: can this collateral token be funded on-chain RIGHT NOW? True only if it is an enabled
// entry in the SETTLE-network registry. This is the single source of truth the disburser must use
// before signing a FUND attestation — it must never trust a drawable flag coming back in a quote.
function isDrawable(id, network = settleNetwork()) {
  const reg = getCollateralRegistry(network);
  return !!(reg[id] && reg[id].enabled);
}

// Enabled share-token contract ids for a network — the exact tokens to look for in a wallet.
function supportedShareTokens(network = activeNetwork()) {
  const reg = getCollateralRegistry(network);
  return Object.keys(reg).filter((id) => reg[id].enabled);
}

// Shape one registry entry for the public UI list, tagging whether it can be drawn on-chain now
// (drawable) vs quote-only. `drawableIds` is the set of enabled settle-network ids.
function shapeEntry(shareToken, v, drawableIds) {
  return {
    shareToken,
    protocol: v.protocol,
    kind: v.kind,
    label: v.label,
    symbol: v.symbol,
    underlyingClass: v.underlyingClass,
    advanceRate: v.advanceBps / 10000,
    liquidationLtv: v.liquidationLtvBps / 10000,
    priceSource: v.priceSource || "underlying",
    parUsd: v.parUsd != null ? v.parUsd : null,
    clawback: v.clawback === true,
    issuer: v.issuer || null,
    faucet: v.faucet || null,
    drawable: drawableIds.has(shareToken), // false = quote-only (valued now, on-chain draw at launch)
  };
}

// Public, UI-friendly list for a single network (defaults to settle). Every entry here is drawable.
function supportedCollateral(network = settleNetwork()) {
  const reg = getCollateralRegistry(network);
  const drawableIds = new Set(supportedShareTokens(settleNetwork()));
  return Object.entries(reg)
    .filter(([, v]) => v.enabled)
    .map(([shareToken, v]) => shapeEntry(shareToken, v, drawableIds));
}

// Public list for GET /collateral/supported: the full QUOTE registry (settle + mainnet), each tagged
// drawable/quote-only. The frontend's collateral picker reads this so quote-only assets (e.g. USDY
// while the escrow is testnet) show up, valued, with the on-chain draw disabled until launch.
function supportedQuoteCollateral() {
  const reg = getQuoteRegistry();
  const drawableIds = new Set(supportedShareTokens(settleNetwork()));
  return Object.entries(reg)
    .filter(([, v]) => v.enabled)
    .map(([shareToken, v]) => shapeEntry(shareToken, v, drawableIds));
}

module.exports = {
  REGISTRIES,
  settleNetwork,
  activeNetwork, // alias of settleNetwork (back-compat)
  getCollateralRegistry,
  getQuoteRegistry,
  isDrawable,
  supportedShareTokens,
  supportedCollateral,
  supportedQuoteCollateral,
};

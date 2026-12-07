// Read-only Soroban helpers for the Stage-B collateral line: the wallet's completed borrow→repay
// cycles (from the Earn pool) and an escrow loan's on-chain state. Both the /collateral/quote endpoint
// and the auto-disburser's assessor use these so the rate they compute is derived from the SAME
// on-chain facts — an honest deposit then matches the engine's signed FUND attestation exactly.
//
// All reads are view-only simulations (no fees, no submission) and degrade to a safe default on any
// failure: cycles → 0 (the highest, most conservative rate), loan → null (skip funding). Never throws.
const { rpc, Contract, TransactionBuilder, Networks, Account, Keypair, scValToNative, nativeToScVal, Address } =
  require("@stellar/stellar-sdk");

const TESTNET_RPC = process.env.TESTNET_RPC_URL || "https://soroban-testnet.stellar.org";
const POOL = process.env.TESTNET_POOL || "CDW4G2YMN5RIXFTS6CW6XVNKPHJI4WZNAMUNHVKQZBD3G7QT45HELX63";
const ESCROW = process.env.TESTNET_ESCROW || "CBABSQ52EBBLIJPTYQRGT7FGZ57ILU4BFFXFWGHFRUOOPQNOYEDLJ7V4";
const ONE = 10_000_000;

const server = new rpc.Server(TESTNET_RPC);
const dummySource = () => new Account(Keypair.random().publicKey(), "0"); // read-only sim source

// Simulate `contract.fn(...args)` and return the native-decoded result, or throw a short error.
async function simRead(contractId, fn, args = []) {
  const tx = new TransactionBuilder(dummySource(), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(String(sim.error).split("\n")[0].slice(0, 160));
  return scValToNative(sim.result.retval);
}

const addrArg = (wallet) => nativeToScVal(new Address(wallet), { type: "address" });

// Completed borrow→repay cycles from the pool's get_history(address). 0 on any failure (new wallet,
// RPC down) — which prices the line at the highest, most conservative rate.
async function readPoolCycles(wallet, poolId = POOL) {
  try {
    const hist = await simRead(poolId, "get_history", [addrArg(wallet)]);
    return Number(hist && hist.cycles_completed || 0) || 0;
  } catch (e) {
    console.error("collateral-onchain: get_history failed for " + wallet + ":", e.message);
    return 0;
  }
}

// An escrow loan's on-chain state, shaped for the disburser. null if it doesn't exist / can't be read.
// Fields come back snake_case from the contract; statuses are enum variant names (e.g. "Open").
async function readEscrowLoan(loanIdHex, escrowId = ESCROW) {
  try {
    const idArg = nativeToScVal(Buffer.from(String(loanIdHex).replace(/^0x/, ""), "hex"), { type: "bytes" });
    const loan = await simRead(escrowId, "get_loan", [idArg]);
    if (!loan) return null;
    // A Soroban enum decodes (without the contract spec) as [variantName, ...data], e.g. ["Open"] or
    // ["MarginCall", deadline]. Take the variant name; fall back to string/object encodings.
    const status = Array.isArray(loan.status) ? loan.status[0]
      : typeof loan.status === "string" ? loan.status
      : (loan.status && Object.keys(loan.status)[0]) || null;
    return {
      loanId: String(loanIdHex).replace(/^0x/, ""),
      borrower: loan.borrower,
      collateralToken: loan.collateral_token,
      collateralAmount: BigInt(loan.collateral_amount),
      principal: BigInt(loan.principal),
      aprBps: Number(loan.apr_bps),
      lastSeq: Number(loan.last_seq || 0),
      status,
    };
  } catch (e) {
    console.error("collateral-onchain: get_loan failed for " + loanIdHex + ":", e.message);
    return null;
  }
}

// USD value (in stroops, 7dp) of a collateral position, from the registry's price source. Mirrors the
// frontend valueOf(): "par" uses parUsd; "underlying" reads the vault's share→asset conversion.
async function collateralValueStroops(shareToken, rawAmount, reg) {
  const amount = BigInt(rawAmount);
  if (!reg) return null;
  if (reg.priceSource === "par") {
    const par = reg.parUsd != null ? reg.parUsd : 1;
    return BigInt(Math.round(Number(amount) * par));
  }
  try {
    const out = await simRead(shareToken, "get_asset_amounts_per_shares", [nativeToScVal(amount, { type: "i128" })]);
    const first = Array.isArray(out) ? out[0] : out;
    return BigInt(first || 0n);
  } catch (e) {
    console.error("collateral-onchain: value read failed for " + shareToken + ":", e.message);
    return null;
  }
}

module.exports = { readPoolCycles, readEscrowLoan, collateralValueStroops, simRead, ONE, POOL, ESCROW };

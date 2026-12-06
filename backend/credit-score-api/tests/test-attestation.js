const assert = require("assert");
const att = require("../attestation");

// 1. Byte layout must match the contract's attestation_message (contracts/collateral-escrow/src/lib.rs):
//    loan_id(32) || kind(1) || seq(8 BE) || expiry(8 BE) || amount(16 BE i128) || apr_bps(4 BE u32)
// Risk actions (release/liquidate/margin) sign apr_bps = 0; only FUND binds a real rate.
const loanIdHex = "04".repeat(32);
const params = { loanId: loanIdHex, kind: "release", seq: 1, expiry: 2_000_000, amount: 200 };
const msg = att.buildMessage(params);
assert.strictEqual(msg.length, 69, "message must be 69 bytes");
assert.ok(msg.subarray(0, 32).equals(Buffer.from(loanIdHex, "hex")), "loan_id first 32 bytes");
assert.strictEqual(msg[32], 1, "kind byte (release=1)");
assert.ok(msg.subarray(33, 41).equals(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])), "seq u64 BE");
assert.ok(msg.subarray(41, 49).equals(Buffer.from([0, 0, 0, 0, 0, 0x1e, 0x84, 0x80])), "expiry u64 BE (2_000_000)");
assert.ok(msg.subarray(49, 65).equals(Buffer.from("000000000000000000000000000000c8", "hex")), "amount i128 BE (200)");
assert.ok(msg.subarray(65, 69).equals(Buffer.from([0, 0, 0, 0])), "apr_bps u32 BE = 0 for release");

// 1b. A FUND attestation binds apr_bps in the 4-byte tail (1200 bps = 0x04B0).
const fundMsg = att.buildMessage({ loanId: loanIdHex, kind: "fund", seq: 1, expiry: 2_000_000, amount: 600, aprBps: 1200 });
assert.strictEqual(fundMsg.length, 69, "fund message is 69 bytes");
assert.strictEqual(fundMsg[32], 4, "kind byte (fund=4)");
assert.ok(fundMsg.subarray(65, 69).equals(Buffer.from([0, 0, 0x04, 0xb0])), "apr_bps u32 BE (1200)");

// 2. Helpers.
assert.ok(att.u64be(1).equals(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])));
assert.ok(att.u32be(1200).equals(Buffer.from([0, 0, 0x04, 0xb0])), "u32be(1200)");
assert.strictEqual(att.i128be(200).length, 16);
assert.strictEqual(att.i128be(200)[15], 0xc8);
assert.deepStrictEqual(att.KIND, { release: 1, liquidate: 2, margin_call: 3, fund: 4 });

// 3. Key from a 32-byte seed -> 32-byte raw public key (what the contract stores).
const seed = "07".repeat(32);
const priv = att.engineKeyFromSeed(seed);
const pub = att.publicKeyRaw(priv);
assert.strictEqual(pub.length, 32, "raw ed25519 public key is 32 bytes");

// 4. Sign -> 64-byte raw signature that verifies against the raw public key.
const sig = att.sign(params, priv);
assert.strictEqual(sig.length, 64, "signature is 64 bytes");
assert.strictEqual(att.verify(params, sig, pub), true, "valid signature verifies");

// 5. Any tamper (amount, kind, seq, expiry, loan_id) must fail verification.
assert.strictEqual(att.verify({ ...params, amount: 201 }, sig, pub), false, "tampered amount rejected");
assert.strictEqual(att.verify({ ...params, kind: "liquidate" }, sig, pub), false, "tampered kind rejected");
assert.strictEqual(att.verify({ ...params, seq: 2 }, sig, pub), false, "tampered seq rejected");
assert.strictEqual(att.verify({ ...params, expiry: 2_000_001 }, sig, pub), false, "tampered expiry rejected");
assert.strictEqual(att.verify({ ...params, loanId: "05".repeat(32) }, sig, pub), false, "tampered loan_id rejected");

// 6. ed25519 is deterministic: signing the same message twice gives the same signature.
assert.ok(att.sign(params, priv).equals(sig), "deterministic signature");

// 7. Negative / large i128 amounts round-trip through the two's-complement encoding.
const big = { ...params, amount: "170141183460469231731687303715884105727" }; // i128::MAX
const sigBig = att.sign(big, priv);
assert.strictEqual(att.verify(big, sigBig, pub), true, "i128::MAX amount signs/verifies");

// 8. A FUND attestation verifies, and tampering with apr_bps alone must fail — this is the whole point
//    of binding the rate: a borrower can't swap in a cheaper apr the engine didn't sign.
const fundParams = { loanId: loanIdHex, kind: "fund", seq: 1, expiry: 2_000_000, amount: 600, aprBps: 1200 };
const fundSig = att.sign(fundParams, priv);
assert.strictEqual(att.verify(fundParams, fundSig, pub), true, "fund attestation verifies");
assert.strictEqual(att.verify({ ...fundParams, aprBps: 0 }, fundSig, pub), false, "tampered apr_bps rejected");
assert.strictEqual(att.verify({ ...fundParams, aprBps: 1199 }, fundSig, pub), false, "apr_bps off-by-one rejected");
// A release signature (apr_bps defaults to 0) must NOT verify as if it carried apr_bps 1200.
assert.strictEqual(att.verify({ ...params, aprBps: 1200 }, sig, pub), false, "release sig can't claim a bound apr");

console.log("all attestation assertions passed");

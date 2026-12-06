#![cfg(test)]
extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, BytesN, Env};

// Build the exact attestation byte layout the contract verifies, as a fixed-size array (no std Vec).
// 69 bytes: loan_id(32) || kind(1) || seq(8) || expiry(8) || amount(16) || apr_bps(4). apr_bps is
// bound only for FUND; other kinds sign it as 0.
fn message(loan_id: &[u8; 32], kind: u8, seq: u64, expiry: u64, amount: i128, apr_bps: u32) -> [u8; 69] {
    let mut m = [0u8; 69];
    m[0..32].copy_from_slice(loan_id);
    m[32] = kind;
    m[33..41].copy_from_slice(&seq.to_be_bytes());
    m[41..49].copy_from_slice(&expiry.to_be_bytes());
    m[49..65].copy_from_slice(&amount.to_be_bytes());
    m[65..69].copy_from_slice(&apr_bps.to_be_bytes());
    m
}

struct Setup {
    env: Env,
    client: CollateralEscrowClient<'static>,
    borrower: Address,
    treasury: Address,
    collateral: Address,
    collateral_tok: token::TokenClient<'static>,
    usdc: Address,
    usdc_tok: token::TokenClient<'static>,
    engine_sk: SigningKey,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let borrower = Address::generate(&env);

    // Two Stellar-asset tokens: the dfToken collateral and USDC.
    let collateral_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let usdc_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let collateral = collateral_sac.address();
    let usdc = usdc_sac.address();
    let collateral_tok = token::TokenClient::new(&env, &collateral);
    let usdc_tok = token::TokenClient::new(&env, &usdc);
    token::StellarAssetClient::new(&env, &collateral).mint(&borrower, &1000);
    token::StellarAssetClient::new(&env, &usdc).mint(&treasury, &10_000);

    // Engine ed25519 keypair (deterministic for the test).
    let engine_sk = SigningKey::from_bytes(&[7u8; 32]);
    let engine_key = BytesN::from_array(&env, &engine_sk.verifying_key().to_bytes());

    let id = env.register(CollateralEscrow, ());
    let client = CollateralEscrowClient::new(&env, &id);
    client.initialize(&admin, &engine_key, &treasury, &usdc);
    client.set_asset(&collateral, &true);

    Setup { env, client, borrower, treasury, collateral, collateral_tok, usdc, usdc_tok, engine_sk }
}

fn lid(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn sign(s: &Setup, loan_id: &[u8; 32], kind: u8, seq: u64, expiry: u64, amount: i128, apr_bps: u32) -> BytesN<64> {
    let sig = s.engine_sk.sign(&message(loan_id, kind, seq, expiry, amount, apr_bps));
    BytesN::from_array(&s.env, &sig.to_bytes())
}

// Disburse helper: builds the FUND attestation (engine-signed over principal + apr_bps) that `disburse`
// now requires, using seq=1 (the loan's first attestation) and a far-future expiry. `b` is the loan-id
// fill byte (lid(b) == [b; 32]).
fn fund(s: &Setup, id: &BytesN<32>, b: u8, principal: i128, apr_bps: u32) {
    let expiry = 2_000_000u64;
    let sig = sign(s, &[b; 32], FUND, 1, expiry, principal, apr_bps);
    s.client.disburse(id, &1u64, &expiry, &sig);
}

#[test]
fn full_lifecycle_deposit_disburse_repay_close() {
    let s = setup();
    let id = lid(&s.env, 1);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);

    assert_eq!(s.collateral_tok.balance(&s.borrower), 0);
    assert_eq!(s.collateral_tok.balance(&s.client.address), 1000);

    fund(&s, &id, 1, 600, 1200);
    assert_eq!(s.usdc_tok.balance(&s.borrower), 600);
    assert_eq!(s.usdc_tok.balance(&s.treasury), 9400);
    let loan = s.client.get_loan(&id);
    assert_eq!(loan.debt, 600);
    assert_eq!(loan.status, LoanStatus::Active);

    s.client.record_repayment(&id, &600);
    assert_eq!(s.client.get_loan(&id).debt, 0);

    s.client.close(&id);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 1000); // collateral returned
    assert_eq!(s.client.get_loan(&id).status, LoanStatus::Closed);
}

#[test]
fn borrower_repays_directly_then_closes() {
    let s = setup();
    let id = lid(&s.env, 11);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 11, 600, 1200);
    assert_eq!(s.usdc_tok.balance(&s.borrower), 600);

    // Borrower repays the full debt from their own balance, in one borrower-signed call.
    s.client.repay(&id, &600);
    assert_eq!(s.client.get_loan(&id).debt, 0);
    assert_eq!(s.usdc_tok.balance(&s.borrower), 0);
    assert_eq!(s.usdc_tok.balance(&s.treasury), 10_000); // treasury made whole

    s.client.close(&id);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 1000); // collateral returned
    assert_eq!(s.client.get_loan(&id).status, LoanStatus::Closed);
}

#[test]
fn interest_accrues_and_payoff_clears_the_loan() {
    let s = setup();
    let id = lid(&s.env, 14);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 14, 600, 1200); // start = 1_000_000, debt = 600, apr = 12%

    // Advance one year: simple interest = 600 * 12% = 72. payoff = 672.
    s.env.ledger().with_mut(|l| l.timestamp = 1_000_000 + SECONDS_PER_YEAR);
    assert_eq!(s.client.payoff(&id), 672);

    // Fund the borrower the extra 72 of interest, then repay the full payoff.
    token::StellarAssetClient::new(&s.env, &s.usdc).mint(&s.borrower, &72); // 600 + 72 = 672
    s.client.repay(&id, &672);
    assert_eq!(s.client.get_loan(&id).debt, 0);
    assert_eq!(s.usdc_tok.balance(&s.borrower), 0);
    assert_eq!(s.usdc_tok.balance(&s.treasury), 10_072); // principal back + 72 interest
    assert_eq!(s.client.payoff(&id), 0);

    s.client.close(&id);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 1000);
    assert_eq!(s.client.get_loan(&id).status, LoanStatus::Closed);
}

#[test]
fn repay_caps_at_outstanding_debt() {
    let s = setup();
    let id = lid(&s.env, 12);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 12, 600, 1200);
    // Give the borrower extra USDC so an over-repay is possible, then try to overpay.
    token::StellarAssetClient::new(&s.env, &s.usdc).mint(&s.borrower, &400); // now 1000
    s.client.repay(&id, &1000);
    // Only the 600 of debt is pulled; the surplus stays with the borrower.
    assert_eq!(s.client.get_loan(&id).debt, 0);
    assert_eq!(s.usdc_tok.balance(&s.borrower), 400);
}

#[test]
fn repay_rejected_before_funding() {
    let s = setup();
    let id = lid(&s.env, 13);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    // Loan is Open (unfunded) -> not live -> repay rejected.
    let res = s.client.try_repay(&id, &100);
    assert_eq!(res, Err(Ok(Error::BadStatus.into())));
}

#[test]
fn withdraw_before_funding() {
    let s = setup();
    let id = lid(&s.env, 2);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    s.client.withdraw(&id);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 1000);
    // Loan entry removed.
    assert!(s.client.try_get_loan(&id).is_err());
}

#[test]
fn cannot_withdraw_after_disburse() {
    let s = setup();
    let id = lid(&s.env, 3);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 3, 600, 1200);
    let res = s.client.try_withdraw(&id);
    assert_eq!(res, Err(Ok(Error::BadStatus.into())));
}

#[test]
fn release_with_attestation_and_replay_protection() {
    let s = setup();
    let id = lid(&s.env, 4);
    let raw = [4u8; 32];
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 4, 600, 1200); // FUND consumes seq=1

    let expiry = 2_000_000u64;
    let sig = sign(&s, &raw, RELEASE, 2, expiry, 200, 0);
    s.client.release(&id, &200, &2, &expiry, &sig);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 200);
    assert_eq!(s.client.get_loan(&id).collateral_amount, 800);

    // Replaying the same seq is rejected.
    let res = s.client.try_release(&id, &200, &2, &expiry, &sig);
    assert_eq!(res, Err(Ok(Error::StaleSeq.into())));
}

#[test]
#[should_panic]
fn release_with_bad_signature_panics() {
    let s = setup();
    let id = lid(&s.env, 5);
    let raw = [5u8; 32];
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 5, 600, 1200);
    // Sign a different amount than we submit -> signature won't match the verified message.
    let expiry = 2_000_000u64;
    let sig = sign(&s, &raw, RELEASE, 2, expiry, 999, 0);
    s.client.release(&id, &200, &2, &expiry, &sig);
}

#[test]
fn release_expired_rejected() {
    let s = setup();
    let id = lid(&s.env, 6);
    let raw = [6u8; 32];
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 6, 600, 1200);
    let expiry = 999_999u64; // already in the past (now = 1_000_000)
    let sig = sign(&s, &raw, RELEASE, 2, expiry, 200, 0); // seq=2 passes the seq check, so expiry is what fails
    let res = s.client.try_release(&id, &200, &2, &expiry, &sig);
    assert_eq!(res, Err(Ok(Error::Expired.into())));
}

#[test]
fn liquidate_returns_surplus() {
    let s = setup();
    let id = lid(&s.env, 7);
    let raw = [7u8; 32];
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 7, 600, 1200);

    let expiry = 2_000_000u64;
    let sig = sign(&s, &raw, LIQUIDATE, 2, expiry, 700, 0);
    s.client.liquidate(&id, &700, &2, &expiry, &sig);

    // seize 700 + 10% liquidation penalty (70) = 770 to treasury; not late, so no extra late fee.
    assert_eq!(s.collateral_tok.balance(&s.treasury), 770); // seized + penalty
    assert_eq!(s.collateral_tok.balance(&s.borrower), 230); // surplus returned
    assert_eq!(s.client.get_loan(&id).status, LoanStatus::Liquidated);
}

#[test]
fn pause_blocks_deposit_but_not_close() {
    let s = setup();
    // An existing funded+repaid loan can still close while paused.
    let id = lid(&s.env, 8);
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    fund(&s, &id, 8, 600, 1200);
    s.client.record_repayment(&id, &600);

    s.client.pause(&true);

    // New deposit blocked.
    let id2 = lid(&s.env, 9);
    token::StellarAssetClient::new(&s.env, &s.collateral).mint(&s.borrower, &500);
    let res = s.client.try_deposit(&id2, &s.borrower, &s.collateral, &500, &100, &1200, &Structure::OpenEnded, &0);
    assert_eq!(res, Err(Ok(Error::Paused.into())));

    // Close still works.
    s.client.close(&id);
    assert_eq!(s.client.get_loan(&id).status, LoanStatus::Closed);
}

#[test]
fn deposit_rejects_non_whitelisted_asset() {
    let s = setup();
    let other = env_other_token(&s);
    let id = lid(&s.env, 10);
    let res = s.client.try_deposit(&id, &s.borrower, &other, &100, &50, &1200, &Structure::OpenEnded, &0);
    assert_eq!(res, Err(Ok(Error::AssetNotAllowed.into())));
}

fn env_other_token(s: &Setup) -> Address {
    let admin = Address::generate(&s.env);
    let sac = s.env.register_stellar_asset_contract_v2(admin);
    let addr = sac.address();
    token::StellarAssetClient::new(&s.env, &addr).mint(&s.borrower, &100);
    addr
}

// ---- cross-stack interop: signatures produced by backend/attestation.js (node:crypto ed25519)
// must be accepted by the contract, proving the off-chain engine and on-chain verifier agree on the
// exact 69-byte layout (including the apr_bps tail). All three constants were generated by
// attestation.js with engine seed 07*32, for loan_id = 04*32:
//   NODE_FUND_SIG: kind=fund,    seq=1, expiry=2_000_000, amount=600,  apr_bps=1200
//   NODE_SIG:      kind=release, seq=2, expiry=2_000_000, amount=200,  apr_bps=0
const NODE_PUB: &str = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
const NODE_FUND_SIG: &str = "8441324072d32ae445896851583a262f18427cc5176815021f09d757de3dbea5359009beebca96724c557606e2a406a4b6457da571271b8828f69dd070c1cc00";
const NODE_SIG: &str = "167b0fb60768e7f317ec29573a9e1665e3a5b909ce75c209b59c8f966005b03d5e9a2c65f7a547fd8ac1f3aed60a3f28f6e06f2d0d006b0cde47990c4b02740d";

fn unhex<const N: usize>(s: &str) -> [u8; N] {
    let mut a = [0u8; N];
    for i in 0..N {
        a[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    a
}

#[test]
fn verifies_node_signed_attestation() {
    let s = setup();
    // Point the contract at the Node engine public key.
    s.client.set_engine_key(&BytesN::from_array(&s.env, &unhex::<32>(NODE_PUB)));
    let id = lid(&s.env, 4); // == [4u8; 32], the loan_id that was signed
    s.client.deposit(&id, &s.borrower, &s.collateral, &1000, &600, &1200, &Structure::OpenEnded, &0);
    // Node-signed FUND attestation disburses the loan (principal=600, apr_bps=1200, seq=1).
    let fund_sig = BytesN::from_array(&s.env, &unhex::<64>(NODE_FUND_SIG));
    s.client.disburse(&id, &1u64, &2_000_000u64, &fund_sig);
    // Node-signed release(amount=200, seq=2, expiry=2_000_000, apr_bps=0).
    let sig = BytesN::from_array(&s.env, &unhex::<64>(NODE_SIG));
    s.client.release(&id, &200, &2, &2_000_000u64, &sig);
    assert_eq!(s.collateral_tok.balance(&s.borrower), 200);
    assert_eq!(s.client.get_loan(&id).collateral_amount, 800);
}

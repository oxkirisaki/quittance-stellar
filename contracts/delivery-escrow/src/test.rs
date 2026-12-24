use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token, Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn setup(env: &Env) -> (Address, Address, Address, Address) {
    let admin = Address::generate(env);
    let payer = Address::generate(env);
    let seller = Address::generate(env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token_id = sac.address();
    env.mock_all_auths();
    token::StellarAssetClient::new(env, &token_id).mint(&payer, &10_000_000);
    (admin, payer, seller, token_id)
}

fn deploy(env: &Env, token_id: &Address) -> Address {
    env.register(DeliveryEscrow, (token_id.clone(),))
}

fn register_seller(env: &Env, escrow: &Address, seller: &Address) {
    env.mock_all_auths();
    crate::DeliveryEscrowClient::new(env, escrow).register_seller(seller);
}

fn pay(
    env: &Env,
    escrow: &Address,
    payer: &Address,
    seller: &Address,
    token_id: &Address,
    amount: i128,
    sla_secs: u64,
) -> u64 {
    env.mock_all_auths();
    let req_hash = BytesN::from_array(env, &[1u8; 32]);
    let body = Bytes::from_slice(env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();
    crate::DeliveryEscrowClient::new(env, escrow).pay(
        payer,
        seller,
        &amount,
        &req_hash,
        &commit_hash,
        &sla_secs,
    )
}

fn commit_hash_for(env: &Env, body: &[u8]) -> BytesN<32> {
    let b = Bytes::from_slice(env, body);
    env.crypto().sha256(&b).to_bytes()
}

// =========================================================================
// Test 1
// =========================================================================

#[test]
fn test_pay_locks_funds_and_records_order() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let id = pay(&env, &escrow, &payer, &seller, &token_id, amount, 3600);

    // USDC moved from payer to escrow
    let tc = token::Client::new(&env, &token_id);
    assert_eq!(tc.balance(&escrow), amount);
    assert_eq!(tc.balance(&payer), 10_000_000 - amount);

    // Order is Locked
    let order = crate::DeliveryEscrowClient::new(&env, &escrow).get_order(&id).unwrap();
    assert!(order.status == Status::Locked);
    assert_eq!(order.amount, amount);
    assert_eq!(order.payer, payer);
    assert_eq!(order.seller, seller);

    // next_id incremented
    assert_eq!(crate::DeliveryEscrowClient::new(&env, &escrow).next_id(), 2);
}

// =========================================================================
// Test 2
// =========================================================================

#[test]
fn test_pay_unregistered_seller_fails() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    // seller NOT registered

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let body = Bytes::from_slice(&env, b"body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    let res = crate::DeliveryEscrowClient::new(&env, &escrow)
        .try_pay(
            &payer,
            &seller,
            &500i128,
            &req_hash,
            &commit_hash,
            &3600u64,
        );
    assert_eq!(res, Err(Ok(Error::SellerNotRegistered)));
}

// =========================================================================
// Test 3
// =========================================================================

#[test]
fn test_deliver_direct_pays_seller() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &3600u64,
    );

    // deliver_direct
    crate::DeliveryEscrowClient::new(&env, &escrow).deliver_direct(&id, &body);

    // Seller received USDC
    let tc = token::Client::new(&env, &token_id);
    assert_eq!(tc.balance(&seller), amount);
    assert_eq!(tc.balance(&escrow), 0);

    // Order is Delivered with DirectTransfer
    let order = crate::DeliveryEscrowClient::new(&env, &escrow).get_order(&id).unwrap();
    assert!(order.status == Status::Delivered);
    assert!(order.payout == Payout::DirectTransfer);

    // get_release_body matches
    let stored_body = crate::DeliveryEscrowClient::new(&env, &escrow).get_release_body(&id).unwrap();
    assert_eq!(stored_body, body);
}

// =========================================================================
// Test 4
// =========================================================================

#[test]
fn test_deliver_tampered_body_fails() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let body = Bytes::from_slice(&env, b"correct body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &3600u64,
    );

    // Tampered body
    let tampered = Bytes::from_slice(&env, b"tampered body");
    let res = crate::DeliveryEscrowClient::new(&env, &escrow).try_deliver_direct(&id, &tampered);
    assert_eq!(res, Err(Ok(Error::CommitmentMismatch)));
}

// =========================================================================
// Test 5
// =========================================================================

#[test]
fn test_deliver_after_deadline_fails() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let sla_secs: u64 = 3600;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &sla_secs,
    );

    // Advance past deadline
    env.ledger().with_mut(|l| l.timestamp = 1000 + sla_secs + 1);

    let res = crate::DeliveryEscrowClient::new(&env, &escrow).try_deliver_direct(&id, &body);
    assert_eq!(res, Err(Ok(Error::SlaExpired)));
}

// =========================================================================
// Test 6
// =========================================================================

#[test]
fn test_refund_before_and_after_deadline() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let sla_secs: u64 = 3600;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &sla_secs,
    );

    // Refund before deadline -> SlaNotExpired
    let res = crate::DeliveryEscrowClient::new(&env, &escrow).try_refund(&id);
    assert_eq!(res, Err(Ok(Error::SlaNotExpired)));

    // Advance past deadline
    env.ledger().with_mut(|l| l.timestamp = 1000 + sla_secs + 1);

    // Refund succeeds
    crate::DeliveryEscrowClient::new(&env, &escrow).refund(&id);

    let tc = token::Client::new(&env, &token_id);
    assert_eq!(tc.balance(&payer), 10_000_000);
    assert_eq!(tc.balance(&escrow), 0);

    let order = crate::DeliveryEscrowClient::new(&env, &escrow).get_order(&id).unwrap();
    assert!(order.status == Status::Refunded);
}

// =========================================================================
// Test 7
// =========================================================================

#[test]
fn test_refund_after_delivered_fails() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &3600u64,
    );

    // Deliver
    crate::DeliveryEscrowClient::new(&env, &escrow).deliver_direct(&id, &body);

    // Advance past deadline
    env.ledger().with_mut(|l| l.timestamp = 1000 + 3600 + 1);

    // Refund fails because status is Delivered
    let res = crate::DeliveryEscrowClient::new(&env, &escrow).try_refund(&id);
    assert_eq!(res, Err(Ok(Error::WrongStatus)));
}

// =========================================================================
// Test 8
// =========================================================================

#[test]
fn test_non_seller_cannot_deliver() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &3600u64,
    );

    // Now mock auth for a non-seller address only
    let non_seller = Address::generate(&env);
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &non_seller,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &escrow,
            fn_name: "deliver_direct",
            args: (&id, &body).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    let res = crate::DeliveryEscrowClient::new(&env, &escrow).try_deliver_direct(&id, &body);
    assert!(res.is_err());
}

// =========================================================================
// Test 9
// =========================================================================

#[test]
fn test_escrow_check_auth_rules() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);
    let (_admin, payer, seller, token_id) = setup(&env);
    let escrow = deploy(&env, &token_id);
    register_seller(&env, &escrow, &seller);

    let amount: i128 = 500;
    let body = Bytes::from_slice(&env, b"test response body");
    let commit_hash = env.crypto().sha256(&body).to_bytes();

    env.mock_all_auths();
    let req_hash = BytesN::from_array(&env, &[1u8; 32]);
    let id = crate::DeliveryEscrowClient::new(&env, &escrow).pay(
        &payer,
        &seller,
        &amount,
        &req_hash,
        &commit_hash,
        &3600u64,
    );

    let payload = BytesN::from_array(&env, &[0u8; 32]);
    let sig: Val = Val::from_bool(true).into();

    // Helper to build a single Context::Contract
    fn make_contract_context(
        env: &Env,
        contract: &Address,
        fn_name: &soroban_sdk::Symbol,
        args: &soroban_sdk::Vec<Val>,
    ) -> Context {
        Context::Contract(soroban_sdk::auth::ContractContext {
            contract: contract.clone(),
            fn_name: fn_name.clone(),
            args: args.clone(),
        })
    }

    // --- Case 1: Nothing releasing -> ReleaseNotAuthorized ---
    let transfer_fn = soroban_sdk::Symbol::new(&env, "transfer");
    let mut args = soroban_sdk::Vec::new(&env);
    args.push_back(escrow.clone().into_val(&env));
    args.push_back(seller.clone().into_val(&env));
    args.push_back(amount.into_val(&env));

    let ctx = make_contract_context(&env, &token_id, &transfer_fn, &args);
    let mut contexts = Vec::new(&env);
    contexts.push_back(ctx);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &escrow,
        &payload,
        sig.clone(),
        &contexts,
    );
    assert_eq!(res, Err(Ok(Error::ReleaseNotAuthorized)));

    // --- Begin release ---
    env.mock_all_auths();
    crate::DeliveryEscrowClient::new(&env, &escrow).begin_release(&id, &body);

    // --- Case 2: Transfer to wrong recipient -> ReleaseNotAuthorized ---
    let wrong_recipient = Address::generate(&env);
    let mut args2 = soroban_sdk::Vec::new(&env);
    args2.push_back(escrow.clone().into_val(&env));
    args2.push_back(wrong_recipient.into_val(&env));
    args2.push_back(amount.into_val(&env));

    let ctx2 = make_contract_context(&env, &token_id, &transfer_fn, &args2);
    let mut contexts2 = Vec::new(&env);
    contexts2.push_back(ctx2);

    let res2 = env.try_invoke_contract_check_auth::<Error>(
        &escrow,
        &payload,
        sig.clone(),
        &contexts2,
    );
    assert_eq!(res2, Err(Ok(Error::ReleaseNotAuthorized)));

    // --- Case 3: Wrong amount -> ReleaseNotAuthorized ---
    let mut args3 = soroban_sdk::Vec::new(&env);
    args3.push_back(escrow.clone().into_val(&env));
    args3.push_back(seller.clone().into_val(&env));
    args3.push_back((amount + 1).into_val(&env));

    let ctx3 = make_contract_context(&env, &token_id, &transfer_fn, &args3);
    let mut contexts3 = Vec::new(&env);
    contexts3.push_back(ctx3);

    let res3 = env.try_invoke_contract_check_auth::<Error>(
        &escrow,
        &payload,
        sig.clone(),
        &contexts3,
    );
    assert_eq!(res3, Err(Ok(Error::ReleaseNotAuthorized)));

    // --- Case 4: Wrong token -> ReleaseNotAuthorized ---
    let other_sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let mut args4 = soroban_sdk::Vec::new(&env);
    args4.push_back(escrow.clone().into_val(&env));
    args4.push_back(seller.clone().into_val(&env));
    args4.push_back(amount.into_val(&env));

    let ctx4 = make_contract_context(&env, &other_sac.address(), &transfer_fn, &args4);
    let mut contexts4 = Vec::new(&env);
    contexts4.push_back(ctx4);

    let res4 = env.try_invoke_contract_check_auth::<Error>(
        &escrow,
        &payload,
        sig.clone(),
        &contexts4,
    );
    assert_eq!(res4, Err(Ok(Error::ReleaseNotAuthorized)));

    // --- Case 5: Valid transfer -> passes, marks Delivered ---
    let mut args5 = soroban_sdk::Vec::new(&env);
    args5.push_back(escrow.clone().into_val(&env));
    args5.push_back(seller.clone().into_val(&env));
    args5.push_back(amount.into_val(&env));

    let ctx5 = make_contract_context(&env, &token_id, &transfer_fn, &args5);
    let mut contexts5 = Vec::new(&env);
    contexts5.push_back(ctx5);

    let res5 = env.try_invoke_contract_check_auth::<Error>(
        &escrow,
        &payload,
        sig,
        &contexts5,
    );
    assert!(res5.is_ok());

    // Order is Delivered with X402Facilitated
    let order = crate::DeliveryEscrowClient::new(&env, &escrow).get_order(&id).unwrap();
    assert!(order.status == Status::Delivered);
    assert!(order.payout == Payout::X402Facilitated);

    // Releasing is cleared
    assert!(crate::DeliveryEscrowClient::new(&env, &escrow).get_releasing().is_none());
}

// =========================================================================
// Test 10
// =========================================================================

#[test]
fn test_integration_agent_account_pay_deliver_and_refund() {
    use ed25519_dalek::SigningKey;

    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);

    let admin = Address::generate(&env);
    let seller = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token_id = sac.address();
    let escrow = deploy(&env, &token_id);

    let owner_sk = SigningKey::from_bytes(&[11u8; 32]);
    let agent_sk = SigningKey::from_bytes(&[22u8; 32]);
    let owner_pk = BytesN::from_array(&env, &owner_sk.verifying_key().to_bytes());
    let agent_pk = BytesN::from_array(&env, &agent_sk.verifying_key().to_bytes());

    let policy = agent_account::Policy {
        agent_pubkey: agent_pk,
        token: token_id.clone(),
        escrow: escrow.clone(),
        per_tx_cap: 5_000_000,
        window_cap: 10_000_000,
        window_secs: 3600,
        agent_expiry: 9_999_999_999,
        paused: false,
    };
    let agent_account = env.register(agent_account::AgentAccount, (owner_pk, policy));

    env.mock_all_auths();
    env.mock_all_auths();
    token::StellarAssetClient::new(&env, &token_id).mint(&agent_account, &10_000_000);
    register_seller(&env, &escrow, &seller);

    let tc = token::Client::new(&env, &token_id);
    let client = crate::DeliveryEscrowClient::new(&env, &escrow);

    // Case A: AgentAccount pays DeliveryEscrow -> seller delivers
    let body1 = Bytes::from_slice(&env, br#"{"city":"jakarta","risk":"low"}"#);
    let commit1 = env.crypto().sha256(&body1).to_bytes();
    let req1 = BytesN::from_array(&env, &[1u8; 32]);
    let id1 = client.pay(&agent_account, &seller, &1_000_000, &req1, &commit1, &600u64);
    assert_eq!(tc.balance(&agent_account), 9_000_000);
    assert_eq!(tc.balance(&escrow), 1_000_000);

    client.deliver_direct(&id1, &body1);
    assert_eq!(tc.balance(&seller), 1_000_000);
    assert_eq!(tc.balance(&escrow), 0);
    let order1 = client.get_order(&id1).unwrap();
    assert_eq!(order1.status, Status::Delivered);
    assert_eq!(order1.payout, Payout::DirectTransfer);

    // Case B: AgentAccount pays DeliveryEscrow -> SLA expires -> permissionless refund
    let body2 = Bytes::from_slice(&env, br#"{"city":"jakarta","risk":"high"}"#);
    let commit2 = env.crypto().sha256(&body2).to_bytes();
    let req2 = BytesN::from_array(&env, &[2u8; 32]);
    let id2 = client.pay(&agent_account, &seller, &2_000_000, &req2, &commit2, &600u64);
    assert_eq!(tc.balance(&agent_account), 7_000_000);
    assert_eq!(tc.balance(&escrow), 2_000_000);

    env.ledger().with_mut(|l| l.timestamp = 1000 + 601);
    client.refund(&id2);
    assert_eq!(tc.balance(&agent_account), 9_000_000);
    assert_eq!(tc.balance(&escrow), 0);
    let order2 = client.get_order(&id2).unwrap();
    assert_eq!(order2.status, Status::Refunded);
}

// =========================================================================
// Test 11
// =========================================================================

#[test]
fn test_integration_agent_policy_blocks_over_cap_and_direct_seller() {
    use ed25519_dalek::{Signer, SigningKey};

    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1000);

    let admin = Address::generate(&env);
    let seller = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token_id = sac.address();
    let escrow = deploy(&env, &token_id);

    let owner_sk = SigningKey::from_bytes(&[33u8; 32]);
    let agent_sk = SigningKey::from_bytes(&[44u8; 32]);
    let owner_pk = BytesN::from_array(&env, &owner_sk.verifying_key().to_bytes());
    let agent_pk = BytesN::from_array(&env, &agent_sk.verifying_key().to_bytes());

    let policy = agent_account::Policy {
        agent_pubkey: agent_pk,
        token: token_id.clone(),
        escrow: escrow.clone(),
        per_tx_cap: 100_000,
        window_cap: 500_000,
        window_secs: 3600,
        agent_expiry: 9_999_999_999,
        paused: false,
    };
    let agent_account = env.register(agent_account::AgentAccount, (owner_pk, policy));

    // Case A: Agent signs transfer of 200_000 (> per_tx_cap 100_000) to escrow -> PerTxCapExceeded
    let payload_arr = [7u8; 32];
    let payload = BytesN::from_array(&env, &payload_arr);
    let sig = agent_account::AccountSig {
        role: agent_account::Role::Agent,
        signature: BytesN::from_array(&env, &agent_sk.sign(&payload_arr).to_bytes()),
    };

    let mut args_over = Vec::new(&env);
    args_over.push_back(agent_account.clone().into_val(&env));
    args_over.push_back(escrow.clone().into_val(&env));
    args_over.push_back(200_000i128.into_val(&env));

    let mut ctx_over = Vec::new(&env);
    ctx_over.push_back(Context::Contract(soroban_sdk::auth::ContractContext {
        contract: token_id.clone(),
        fn_name: Symbol::new(&env, "transfer"),
        args: args_over,
    }));

    let res_over = env.try_invoke_contract_check_auth::<agent_account::Error>(
        &agent_account,
        &payload,
        sig.clone().into_val(&env),
        &ctx_over,
    );
    assert_eq!(res_over, Err(Ok(agent_account::Error::PerTxCapExceeded)));

    // Case B: Agent signs direct SAC transfer to seller (not escrow) -> ScopeViolation
    let mut args_direct = Vec::new(&env);
    args_direct.push_back(agent_account.clone().into_val(&env));
    args_direct.push_back(seller.clone().into_val(&env));
    args_direct.push_back(50_000i128.into_val(&env));

    let mut ctx_direct = Vec::new(&env);
    ctx_direct.push_back(Context::Contract(soroban_sdk::auth::ContractContext {
        contract: token_id.clone(),
        fn_name: Symbol::new(&env, "transfer"),
        args: args_direct,
    }));

    let res_direct = env.try_invoke_contract_check_auth::<agent_account::Error>(
        &agent_account,
        &payload,
        sig.into_val(&env),
        &ctx_direct,
    );
    assert_eq!(res_direct, Err(Ok(agent_account::Error::ScopeViolation)));
}

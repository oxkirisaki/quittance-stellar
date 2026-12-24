use super::*;
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{Address as _, Ledger},
    vec, Address, BytesN, IntoVal, Symbol, Val, Vec,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn make_key(seed: u8) -> ed25519_dalek::SigningKey {
    ed25519_dalek::SigningKey::from_bytes(&[seed; 32])
}

fn sign_payload(key: &ed25519_dalek::SigningKey, payload: &[u8; 32]) -> BytesN<64> {
    use ed25519_dalek::Signer;
    BytesN::from_array(&soroban_sdk::Env::default(), &key.sign(payload).to_bytes())
}

fn sign_with_env(
    env: &soroban_sdk::Env,
    key: &ed25519_dalek::SigningKey,
    payload: &[u8; 32],
) -> BytesN<64> {
    use ed25519_dalek::Signer;
    BytesN::from_array(env, &key.sign(payload).to_bytes())
}

fn setup_env(
    owner_key: &ed25519_dalek::SigningKey,
    agent_key: &ed25519_dalek::SigningKey,
    per_tx_cap: i128,
    window_cap: i128,
    window_secs: u64,
    agent_expiry: u64,
) -> (
    soroban_sdk::Env,
    Address,
    Address,
    Address,
    Address,
    BytesN<32>,
    Policy,
) {
    let env = soroban_sdk::Env::default();
    let owner_pk = BytesN::from_array(&env, &owner_key.verifying_key().to_bytes());
    let agent_pk = BytesN::from_array(&env, &agent_key.verifying_key().to_bytes());

    let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let escrow = Address::generate(&env);
    let owner_addr = Address::generate(&env);
    let other = Address::generate(&env);

    let policy = Policy {
        agent_pubkey: agent_pk,
        token: token.clone(),
        escrow: escrow.clone(),
        per_tx_cap,
        window_cap,
        window_secs,
        agent_expiry,
        paused: false,
    };

    let account_id = env.register(AgentAccount, (owner_pk.clone(), policy.clone()));

    (
        env,
        account_id,
        token,
        escrow,
        owner_addr,
        owner_pk,
        policy,
    )
}

fn make_payload(env: &soroban_sdk::Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

fn owner_sig(
    env: &soroban_sdk::Env,
    key: &ed25519_dalek::SigningKey,
    payload: &BytesN<32>,
) -> AccountSig {
    let sig = sign_with_env(env, key, &payload.to_array());
    AccountSig {
        role: Role::Owner,
        signature: sig,
    }
}

fn agent_sig(
    env: &soroban_sdk::Env,
    key: &ed25519_dalek::SigningKey,
    payload: &BytesN<32>,
) -> AccountSig {
    let sig = sign_with_env(env, key, &payload.to_array());
    AccountSig {
        role: Role::Agent,
        signature: sig,
    }
}

fn contract_ctx(contract: &Address, fn_name: &Symbol, args: Vec<Val>) -> Context {
    Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: fn_name.clone(),
        args,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn test_owner_withdraw_and_set_policy() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    // --- set_policy via __check_auth with Owner signature ---
    let new_policy = Policy {
        agent_pubkey: BytesN::from_array(&env, &[2u8; 32]),
        token: token.clone(),
        escrow: escrow.clone(),
        per_tx_cap: 2000,
        window_cap: 8000,
        window_secs: 7200,
        agent_expiry: 9999999999,
        paused: false,
    };

    let payload = make_payload(&env, 10);
    let sig = owner_sig(&env, &owner_key, &payload);

    let set_policy_sym = Symbol::new(&env, "set_policy");
    let contexts = vec![
        &env,
        contract_ctx(&account_id, &set_policy_sym, vec![&env, new_policy.into_val(&env)]),
    ];

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(res.is_ok(), "Owner set_policy should succeed: {:?}", res);

    // --- withdraw via __check_auth with Owner signature ---
    let withdraw_sym = Symbol::new(&env, "withdraw");
    let withdraw_ctx = contract_ctx(
        &account_id,
        &withdraw_sym,
        vec![&env, token.into_val(&env), escrow.into_val(&env), 500i128.into_val(&env)],
    );
    let contexts2 = vec![&env, withdraw_ctx];

    let payload2 = make_payload(&env, 11);
    let sig2 = owner_sig(&env, &owner_key, &payload2);

    let res2 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload2,
        sig2.into_val(&env),
        &contexts2,
    );
    assert!(res2.is_ok(), "Owner withdraw should succeed: {:?}", res2);
}

#[test]
fn test_agent_authorizes_escrow_pay_and_transfer() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let pay_sym = Symbol::new(&env, "pay");
    let transfer_sym = Symbol::new(&env, "transfer");

    let amount: i128 = 500;

    let ctx_pay = contract_ctx(
        &escrow,
        &pay_sym,
        vec![&env, account_id.into_val(&env)],
    );
    let ctx_transfer = contract_ctx(
        &token,
        &transfer_sym,
        vec![
            &env,
            account_id.into_val(&env),
            escrow.into_val(&env),
            amount.into_val(&env),
        ],
    );

    let contexts = vec![&env, ctx_pay, ctx_transfer];

    let payload = make_payload(&env, 20);
    let sig = agent_sig(&env, &agent_key, &payload);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(res.is_ok(), "Agent escrow pay + transfer should succeed: {:?}", res);

    // Verify window.spent incremented
    let window = AgentAccountClient::new(&env, &account_id).get_window();
    assert_eq!(window.spent, amount);
}

#[test]
fn test_agent_transfer_wrong_recipient_fails() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, other, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let transfer_sym = Symbol::new(&env, "transfer");

    // Transfer to `other` instead of `escrow`
    let ctx_transfer = contract_ctx(
        &token,
        &transfer_sym,
        vec![
            &env,
            account_id.into_val(&env),
            other.into_val(&env),
            500i128.into_val(&env),
        ],
    );

    let contexts = vec![&env, ctx_transfer];

    let payload = make_payload(&env, 30);
    let sig = agent_sig(&env, &agent_key, &payload);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res, Err(Ok(Error::ScopeViolation))),
        "Expected ScopeViolation, got: {:?}",
        res
    );
}

#[test]
fn test_agent_transfer_other_token_fails() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, _token, escrow, _owner_addr, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let other_token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let transfer_sym = Symbol::new(&env, "transfer");

    let ctx_transfer = contract_ctx(
        &other_token,
        &transfer_sym,
        vec![
            &env,
            account_id.into_val(&env),
            escrow.into_val(&env),
            500i128.into_val(&env),
        ],
    );

    let contexts = vec![&env, ctx_transfer];

    let payload = make_payload(&env, 40);
    let sig = agent_sig(&env, &agent_key, &payload);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res, Err(Ok(Error::ScopeViolation))),
        "Expected ScopeViolation for other token, got: {:?}",
        res
    );
}

#[test]
fn test_agent_above_per_tx_cap_fails() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let transfer_sym = Symbol::new(&env, "transfer");
    let amount: i128 = policy.per_tx_cap + 1;

    let ctx_transfer = contract_ctx(
        &token,
        &transfer_sym,
        vec![
            &env,
            account_id.into_val(&env),
            escrow.into_val(&env),
            amount.into_val(&env),
        ],
    );

    let contexts = vec![&env, ctx_transfer];

    let payload = make_payload(&env, 50);
    let sig = agent_sig(&env, &agent_key, &payload);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res, Err(Ok(Error::PerTxCapExceeded))),
        "Expected PerTxCapExceeded, got: {:?}",
        res
    );
}

#[test]
fn test_agent_window_cap_and_rollover() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, policy) =
        setup_env(&owner_key, &agent_key, 1000, 2000, 3600, 9999999999);

    let transfer_sym = Symbol::new(&env, "transfer");

    // First spend: 1500 (within per_tx_cap=1000? No, 1500 > 1000)
    // Use per_tx_cap=1000, window_cap=2000
    // Spend 1000 twice -> total 2000 (ok), then 1 more -> exceeds
    let amount: i128 = 1000;

    // First spend
    let ctx1 = contract_ctx(
        &token,
        &transfer_sym,
        vec![&env, account_id.into_val(&env), escrow.into_val(&env), amount.into_val(&env)],
    );
    let contexts1 = vec![&env, ctx1];
    let payload1 = make_payload(&env, 60);
    let sig1 = agent_sig(&env, &agent_key, &payload1);
    let res1 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload1,
        sig1.into_val(&env),
        &contexts1,
    );
    assert!(res1.is_ok(), "First spend should succeed: {:?}", res1);

    // Second spend (total = 2000, still within window_cap)
    let payload2 = make_payload(&env, 61);
    let sig2 = agent_sig(&env, &agent_key, &payload2);
    let res2 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload2,
        sig2.into_val(&env),
        &contexts1,
    );
    assert!(res2.is_ok(), "Second spend should succeed: {:?}", res2);

    // Third spend (total = 3000, exceeds window_cap=2000)
    let payload3 = make_payload(&env, 62);
    let sig3 = agent_sig(&env, &agent_key, &payload3);
    let res3 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload3,
        sig3.into_val(&env),
        &contexts1,
    );
    assert!(
        matches!(res3, Err(Ok(Error::WindowCapExceeded))),
        "Expected WindowCapExceeded, got: {:?}",
        res3
    );

    // Advance ledger past window_secs
    env.ledger().set_timestamp(env.ledger().timestamp() + policy.window_secs + 1);

    // Should succeed again after rollover
    let payload4 = make_payload(&env, 63);
    let sig4 = agent_sig(&env, &agent_key, &payload4);
    let res4 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload4,
        sig4.into_val(&env),
        &contexts1,
    );
    assert!(res4.is_ok(), "Spend after rollover should succeed: {:?}", res4);

    // Verify window.spent reset and only has the new amount
    let window = AgentAccountClient::new(&env, &account_id).get_window();
    assert_eq!(window.spent, amount);
}

#[test]
fn test_agent_expired_and_paused() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 1000);

    let transfer_sym = Symbol::new(&env, "transfer");
    let ctx_transfer = contract_ctx(
        &token,
        &transfer_sym,
        vec![&env, account_id.into_val(&env), escrow.into_val(&env), 500i128.into_val(&env)],
    );
    let contexts = vec![&env, ctx_transfer];

    // Advance past agent_expiry
    env.ledger().set_timestamp(1001);

    let payload = make_payload(&env, 70);
    let sig = agent_sig(&env, &agent_key, &payload);
    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res, Err(Ok(Error::AgentExpired))),
        "Expected AgentExpired, got: {:?}",
        res
    );

    // Now test paused: reset timestamp and set paused
    env.ledger().set_timestamp(500);

    // Set paused via direct call with mock auths
    env.mock_all_auths();
    AgentAccountClient::new(&env, &account_id).pause(&true);
    env.mock_all_auths();

    let payload2 = make_payload(&env, 71);
    let sig2 = agent_sig(&env, &agent_key, &payload2);
    let res2 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload2,
        sig2.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res2, Err(Ok(Error::Paused))),
        "Expected Paused, got: {:?}",
        res2
    );
}

#[test]
fn test_agent_cannot_call_admin_methods() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let set_policy_sym = Symbol::new(&env, "set_policy");
    let rotate_agent_sym = Symbol::new(&env, "rotate_agent");
    let withdraw_sym = Symbol::new(&env, "withdraw");

    // Agent tries set_policy
    let new_policy = Policy {
        agent_pubkey: BytesN::from_array(&env, &[9u8; 32]),
        token: token.clone(),
        escrow: escrow.clone(),
        per_tx_cap: 9999,
        window_cap: 99999,
        window_secs: 3600,
        agent_expiry: 9999999999,
        paused: false,
    };
    let ctx_set_policy = contract_ctx(
        &account_id,
        &set_policy_sym,
        vec![&env, new_policy.into_val(&env)],
    );
    let contexts_set = vec![&env, ctx_set_policy];

    let payload = make_payload(&env, 80);
    let sig = agent_sig(&env, &agent_key, &payload);
    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts_set,
    );
    assert!(
        matches!(res, Err(Ok(Error::ScopeViolation))),
        "Agent set_policy should fail with ScopeViolation, got: {:?}",
        res
    );

    // Agent tries rotate_agent
    let ctx_rotate = contract_ctx(
        &account_id,
        &rotate_agent_sym,
        vec![&env, BytesN::from_array(&env, &[9u8; 32]).into_val(&env)],
    );
    let contexts_rotate = vec![&env, ctx_rotate];

    let payload2 = make_payload(&env, 81);
    let sig2 = agent_sig(&env, &agent_key, &payload2);
    let res2 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload2,
        sig2.into_val(&env),
        &contexts_rotate,
    );
    assert!(
        matches!(res2, Err(Ok(Error::ScopeViolation))),
        "Agent rotate_agent should fail with ScopeViolation, got: {:?}",
        res2
    );

    // Agent tries withdraw
    let ctx_withdraw = contract_ctx(
        &account_id,
        &withdraw_sym,
        vec![&env, token.into_val(&env), escrow.into_val(&env), 500i128.into_val(&env)],
    );
    let contexts_withdraw = vec![&env, ctx_withdraw];

    let payload3 = make_payload(&env, 82);
    let sig3 = agent_sig(&env, &agent_key, &payload3);
    let res3 = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload3,
        sig3.into_val(&env),
        &contexts_withdraw,
    );
    assert!(
        matches!(res3, Err(Ok(Error::ScopeViolation))),
        "Agent withdraw should fail with ScopeViolation, got: {:?}",
        res3
    );
}

#[test]
fn test_rotate_agent_invalidates_old_key() {
    let owner_key = make_key(1);
    let agent_key_old = make_key(2);
    let agent_key_new = make_key(3);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key_old, 1000, 5000, 3600, 9999999999);

    let transfer_sym = Symbol::new(&env, "transfer");
    let ctx_transfer = contract_ctx(
        &token,
        &transfer_sym,
        vec![&env, account_id.into_val(&env), escrow.into_val(&env), 500i128.into_val(&env)],
    );
    let contexts = vec![&env, ctx_transfer];

    // Rotate agent to new key (use mock auths for admin call)
    env.mock_all_auths();
    let new_pubkey = BytesN::from_array(&env, &agent_key_new.verifying_key().to_bytes());
    AgentAccountClient::new(&env, &account_id).rotate_agent(&new_pubkey);
    env.mock_all_auths();

    // Old agent key should fail (ed25519_verify will trap -> Err(Err(_)))
    let payload_old = make_payload(&env, 90);
    let sig_old = agent_sig(&env, &agent_key_old, &payload_old);
    let res_old = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload_old,
        sig_old.into_val(&env),
        &contexts,
    );
    assert!(
        res_old.is_err(),
        "Old agent key should fail after rotation, got: {:?}",
        res_old
    );

    // New agent key should succeed
    let payload_new = make_payload(&env, 91);
    let sig_new = agent_sig(&env, &agent_key_new, &payload_new);
    let res_new = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload_new,
        sig_new.into_val(&env),
        &contexts,
    );
    assert!(
        res_new.is_ok(),
        "New agent key should succeed after rotation, got: {:?}",
        res_new
    );
}

#[test]
fn test_agent_approve_fails() {
    let owner_key = make_key(1);
    let agent_key = make_key(2);
    let (env, account_id, token, escrow, _owner_addr, _owner_pk, _policy) =
        setup_env(&owner_key, &agent_key, 1000, 5000, 3600, 9999999999);

    let approve_sym = Symbol::new(&env, "approve");

    // token.approve(self, escrow, amount, expiration)
    let ctx_approve = contract_ctx(
        &token,
        &approve_sym,
        vec![
            &env,
            account_id.into_val(&env),
            escrow.into_val(&env),
            500i128.into_val(&env),
            1000u64.into_val(&env),
        ],
    );

    let contexts = vec![&env, ctx_approve];

    let payload = make_payload(&env, 100);
    let sig = agent_sig(&env, &agent_key, &payload);

    let res = env.try_invoke_contract_check_auth::<Error>(
        &account_id,
        &payload,
        sig.into_val(&env),
        &contexts,
    );
    assert!(
        matches!(res, Err(Ok(Error::ScopeViolation))),
        "Agent approve should fail with ScopeViolation, got: {:?}",
        res
    );
}

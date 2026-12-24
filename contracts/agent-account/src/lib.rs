#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    token, Address, Bytes, BytesN, Env, Symbol, TryFromVal, Vec,
};

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadOwnerSignature = 1,
    BadAgentSignature = 2,
    AgentExpired = 3,
    Paused = 4,
    ScopeViolation = 5,
    PerTxCapExceeded = 6,
    WindowCapExceeded = 7,
    InvalidPolicy = 8,
}

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Owner,
    Policy,
    Window,
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub agent_pubkey: BytesN<32>,
    pub token: Address,
    pub escrow: Address,
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_secs: u64,
    pub agent_expiry: u64,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Window {
    pub start: u64,
    pub spent: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Role {
    Owner,
    Agent,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountSig {
    pub role: Role,
    pub signature: BytesN<64>,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[contractevent]
#[derive(Clone, Debug)]
pub struct PolicySet {
    pub per_tx_cap: i128,
    pub window_cap: i128,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct AgentRotated {
    pub new_pubkey: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct PausedEvent {
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct AgentSpend {
    pub amount: i128,
    pub window_spent: i128,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct WithdrawEvent {
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn load_policy(env: &Env) -> Policy {
    env.storage()
        .instance()
        .get(&DataKey::Policy)
        .expect("policy not initialised")
}

fn load_owner(env: &Env) -> BytesN<32> {
    env.storage()
        .instance()
        .get(&DataKey::Owner)
        .expect("owner not initialised")
}

fn load_window(env: &Env) -> Window {
    env.storage()
        .instance()
        .get(&DataKey::Window)
        .expect("window not initialised")
}

fn save_window(env: &Env, w: &Window) {
    env.storage().instance().set(&DataKey::Window, w);
}

fn save_policy(env: &Env, p: &Policy) {
    env.storage().instance().set(&DataKey::Policy, p);
}

fn save_owner(env: &Env, o: &BytesN<32>) {
    env.storage().instance().set(&DataKey::Owner, o);
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct AgentAccount;

#[contractimpl]
impl AgentAccount {
    pub fn __constructor(env: Env, owner: BytesN<32>, policy: Policy) -> Result<(), Error> {
        if policy.per_tx_cap <= 0 || policy.window_cap < policy.per_tx_cap || policy.window_secs == 0
        {
            return Err(Error::InvalidPolicy);
        }

        let now = env.ledger().timestamp();
        save_owner(&env, &owner);
        save_policy(&env, &policy);
        save_window(&env, &Window { start: now, spent: 0 });
        Ok(())
    }

    // -- Admin methods (owner-only via require_auth) -----------------------

    pub fn set_policy(env: Env, policy: Policy) -> Result<(), Error> {
        env.current_contract_address().require_auth();

        if policy.per_tx_cap <= 0 || policy.window_cap < policy.per_tx_cap || policy.window_secs == 0
        {
            return Err(Error::InvalidPolicy);
        }

        let per_tx_cap = policy.per_tx_cap;
        let window_cap = policy.window_cap;
        save_policy(&env, &policy);
        PolicySet {
            per_tx_cap,
            window_cap,
        }
        .publish(&env);
        Ok(())
    }

    pub fn rotate_agent(env: Env, new_pubkey: BytesN<32>) {
        env.current_contract_address().require_auth();

        let mut policy = load_policy(&env);
        policy.agent_pubkey = new_pubkey.clone();
        save_policy(&env, &policy);
        AgentRotated { new_pubkey }.publish(&env);
    }

    pub fn pause(env: Env, paused: bool) {
        env.current_contract_address().require_auth();

        let mut policy = load_policy(&env);
        policy.paused = paused;
        save_policy(&env, &policy);
        PausedEvent { paused }.publish(&env);
    }

    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        env.current_contract_address().require_auth();

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&env.current_contract_address(), &to, &amount);
        WithdrawEvent { token, to, amount }.publish(&env);
    }

    // -- View methods ------------------------------------------------------

    pub fn get_policy(env: Env) -> Policy {
        load_policy(&env)
    }

    pub fn get_window(env: Env) -> Window {
        load_window(&env)
    }

    pub fn owner(env: Env) -> BytesN<32> {
        load_owner(&env)
    }
}

// ---------------------------------------------------------------------------
// CustomAccountInterface
// ---------------------------------------------------------------------------

#[contractimpl]
impl CustomAccountInterface for AgentAccount {
    type Signature = AccountSig;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: AccountSig,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let payload_bytes = Bytes::from_array(&env, &signature_payload.to_array());

        match signature.role {
            Role::Owner => {
                let owner = load_owner(&env);
                env.crypto()
                    .ed25519_verify(&owner, &payload_bytes, &signature.signature);
                Ok(())
            }
            Role::Agent => {
                let policy = load_policy(&env);

                // 1. Verify Ed25519 signature against the agent public key.
                env.crypto().ed25519_verify(
                    &policy.agent_pubkey,
                    &payload_bytes,
                    &signature.signature,
                );

                // 2. Not paused.
                if policy.paused {
                    return Err(Error::Paused);
                }

                // 3. Agent key not expired.
                let now = env.ledger().timestamp();
                if now > policy.agent_expiry {
                    return Err(Error::AgentExpired);
                }

                // 4. Must have at least one auth context.
                if auth_contexts.is_empty() {
                    return Err(Error::ScopeViolation);
                }

                // 5. Inspect every context.
                let mut total_spend: i128 = 0;
                let self_addr = env.current_contract_address();
                let pay_sym = Symbol::new(&env, "pay");
                let transfer_sym = Symbol::new(&env, "transfer");

                for i in 0..auth_contexts.len() {
                    let ctx = auth_contexts.get_unchecked(i);
                    match ctx {
                        Context::Contract(cc) => {
                            if cc.contract == policy.escrow && cc.fn_name == pay_sym {
                                if cc.args.is_empty() {
                                    return Err(Error::ScopeViolation);
                                }
                                let payer =
                                    Address::try_from_val(&env, &cc.args.get_unchecked(0))
                                        .map_err(|_| Error::ScopeViolation)?;
                                if payer != self_addr {
                                    return Err(Error::ScopeViolation);
                                }
                            } else if cc.contract == policy.token && cc.fn_name == transfer_sym {
                                if cc.args.len() != 3 {
                                    return Err(Error::ScopeViolation);
                                }
                                let from =
                                    Address::try_from_val(&env, &cc.args.get_unchecked(0))
                                        .map_err(|_| Error::ScopeViolation)?;
                                let to =
                                    Address::try_from_val(&env, &cc.args.get_unchecked(1))
                                        .map_err(|_| Error::ScopeViolation)?;
                                let amount =
                                    i128::try_from_val(&env, &cc.args.get_unchecked(2))
                                        .map_err(|_| Error::ScopeViolation)?;

                                if from != self_addr {
                                    return Err(Error::ScopeViolation);
                                }
                                if to != policy.escrow {
                                    return Err(Error::ScopeViolation);
                                }
                                if amount <= 0 {
                                    return Err(Error::ScopeViolation);
                                }
                                if amount > policy.per_tx_cap {
                                    return Err(Error::PerTxCapExceeded);
                                }
                                total_spend = total_spend
                                    .checked_add(amount)
                                    .ok_or(Error::PerTxCapExceeded)?;
                            } else {
                                return Err(Error::ScopeViolation);
                            }
                        }
                        _ => return Err(Error::ScopeViolation),
                    }
                }

                // 6. Window accounting.
                if total_spend > 0 {
                    let mut window = load_window(&env);
                    if now >= window.start.saturating_add(policy.window_secs) {
                        window.start = now;
                        window.spent = 0;
                    }
                    let new_spent = window
                        .spent
                        .checked_add(total_spend)
                        .ok_or(Error::WindowCapExceeded)?;
                    if new_spent > policy.window_cap {
                        return Err(Error::WindowCapExceeded);
                    }
                    window.spent = new_spent;
                    save_window(&env, &window);
                    AgentSpend {
                        amount: total_spend,
                        window_spent: window.spent,
                    }
                    .publish(&env);
                }

                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod test;

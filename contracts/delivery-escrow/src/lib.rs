#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contractmeta, contracttype,
    crypto::Hash,
    symbol_short, token, Address, Bytes, BytesN, Env, Symbol, TryFromVal, Val, Vec,
};

contractmeta!(key = "Title", val = "Quittance Delivery Escrow");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Locked,
    Delivered,
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Payout {
    None,
    X402Facilitated,
    DirectTransfer,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Order {
    pub id: u64,
    pub payer: Address,
    pub seller: Address,
    pub asset: Address,
    pub amount: i128,
    pub request_hash: BytesN<32>,
    pub commit_hash: BytesN<32>,
    pub sla_deadline: u64,
    pub created_at: u64,
    pub status: Status,
    pub payout: Payout,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReleasingInfo {
    pub order_id: u64,
    pub started_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Asset,
    NextId,
    Order(u64),
    Seller(Address),
    Releasing,
    ReleaseBody(u64),
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
#[repr(u32)]
pub enum Error {
    SellerNotRegistered = 1,
    BadAmount = 2,
    BadSla = 3,
    OrderNotFound = 4,
    WrongStatus = 5,
    CommitmentMismatch = 6,
    SlaExpired = 7,
    SlaNotExpired = 8,
    BodyTooLarge = 9,
    ReleaseNotAuthorized = 10,
    ReleaseBusy = 11,
    Unauthorized = 12,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[contractevent]
#[derive(Clone, Debug)]
pub struct SellerRegisteredEvent {
    pub seller: Address,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct LockedEvent {
    pub id: u64,
    pub payer: Address,
    pub seller: Address,
    pub amount: i128,
    pub request_hash: BytesN<32>,
    pub commit_hash: BytesN<32>,
    pub sla_deadline: u64,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct ReleaseStartedEvent {
    pub id: u64,
    pub commit_hash: BytesN<32>,
    pub response_body: Bytes,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct DeliveredEvent {
    pub id: u64,
    pub delivered_hash: BytesN<32>,
    pub payout: Payout,
    pub response_body: Bytes,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct RefundedEvent {
    pub id: u64,
    pub amount: i128,
    pub reason: Symbol,
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct DeliveryEscrow;

impl DeliveryEscrow {
    fn load_order(env: &Env, id: u64) -> Result<Order, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Order(id))
            .ok_or(Error::OrderNotFound)
    }

    fn save_order(env: &Env, order: &Order) {
        env.storage()
            .persistent()
            .set(&DataKey::Order(order.id), order);
    }

    fn is_seller_internal(env: &Env, seller: &Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Seller(seller.clone()))
            .unwrap_or(false)
    }

    fn get_asset_internal(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Asset)
            .expect("Asset not initialised")
    }

    fn get_next_id_internal(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64)
    }

    fn set_next_id_internal(env: &Env, id: u64) {
        env.storage().instance().set(&DataKey::NextId, &id);
    }

    fn get_releasing_internal(env: &Env) -> Option<ReleasingInfo> {
        env.storage().instance().get(&DataKey::Releasing)
    }

    fn set_releasing_internal(env: &Env, info: &ReleasingInfo) {
        env.storage().instance().set(&DataKey::Releasing, info);
    }

    fn clear_releasing_internal(env: &Env) {
        env.storage().instance().remove(&DataKey::Releasing);
    }

    fn get_release_body_internal(env: &Env, id: u64) -> Option<Bytes> {
        env.storage().persistent().get(&DataKey::ReleaseBody(id))
    }

    fn set_release_body_internal(env: &Env, id: u64, body: &Bytes) {
        env.storage()
            .persistent()
            .set(&DataKey::ReleaseBody(id), body);
    }

    fn validate_delivery(env: &Env, order: &Order, response_body: &Bytes) -> Result<(), Error> {
        if order.status != Status::Locked {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() > order.sla_deadline {
            return Err(Error::SlaExpired);
        }
        if response_body.len() > 8192 {
            return Err(Error::BodyTooLarge);
        }
        let body_hash = env.crypto().sha256(response_body);
        if body_hash.to_bytes() != order.commit_hash {
            return Err(Error::CommitmentMismatch);
        }
        Ok(())
    }
}

#[contractimpl]
impl DeliveryEscrow {
    pub fn __constructor(env: Env, asset: Address) {
        env.storage().instance().set(&DataKey::Asset, &asset);
        env.storage().instance().set(&DataKey::NextId, &1u64);
    }

    pub fn register_seller(env: Env, seller: Address) {
        seller.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Seller(seller.clone()), &true);
        SellerRegisteredEvent { seller }.publish(&env);
    }

    pub fn is_seller(env: Env, seller: Address) -> bool {
        Self::is_seller_internal(&env, &seller)
    }

    pub fn pay(
        env: Env,
        payer: Address,
        seller: Address,
        amount: i128,
        request_hash: BytesN<32>,
        commit_hash: BytesN<32>,
        sla_secs: u64,
    ) -> Result<u64, Error> {
        // Binds payer's auth to all 6 arguments: (payer, seller, amount, request_hash, commit_hash, sla_secs).
        payer.require_auth();

        if !Self::is_seller_internal(&env, &seller) {
            return Err(Error::SellerNotRegistered);
        }
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        if !(30..=86400).contains(&sla_secs) {
            return Err(Error::BadSla);
        }

        let asset = Self::get_asset_internal(&env);
        let contract_addr = env.current_contract_address();

        // Pull funds from payer into escrow.
        token::Client::new(&env, &asset).transfer(&payer, &contract_addr, &amount);

        let id = Self::get_next_id_internal(&env);
        let created_at = env.ledger().timestamp();
        let sla_deadline = created_at + sla_secs;

        let order = Order {
            id,
            payer: payer.clone(),
            seller: seller.clone(),
            asset,
            amount,
            request_hash: request_hash.clone(),
            commit_hash: commit_hash.clone(),
            sla_deadline,
            created_at,
            status: Status::Locked,
            payout: Payout::None,
        };

        Self::save_order(&env, &order);
        Self::set_next_id_internal(&env, id + 1);

        LockedEvent {
            id,
            payer,
            seller,
            amount,
            request_hash,
            commit_hash,
            sla_deadline,
        }
        .publish(&env);

        Ok(id)
    }

    pub fn begin_release(env: Env, order_id: u64, response_body: Bytes) -> Result<(), Error> {
        let order = Self::load_order(&env, order_id)?;
        order.seller.require_auth();

        Self::validate_delivery(&env, &order, &response_body)?;

        if env.storage().instance().has(&DataKey::Releasing) {
            return Err(Error::ReleaseBusy);
        }

        let info = ReleasingInfo {
            order_id,
            started_ledger: env.ledger().sequence(),
        };
        Self::set_releasing_internal(&env, &info);
        Self::set_release_body_internal(&env, order_id, &response_body);

        ReleaseStartedEvent {
            id: order_id,
            commit_hash: order.commit_hash,
            response_body,
        }
        .publish(&env);

        Ok(())
    }

    pub fn deliver_direct(env: Env, order_id: u64, response_body: Bytes) -> Result<(), Error> {
        let mut order = Self::load_order(&env, order_id)?;
        order.seller.require_auth();

        Self::validate_delivery(&env, &order, &response_body)?;

        if let Some(info) = Self::get_releasing_internal(&env) {
            if info.order_id == order_id {
                Self::clear_releasing_internal(&env);
            }
        }

        let asset = Self::get_asset_internal(&env);
        let contract_addr = env.current_contract_address();

        token::Client::new(&env, &asset).transfer(&contract_addr, &order.seller, &order.amount);

        order.status = Status::Delivered;
        order.payout = Payout::DirectTransfer;
        Self::save_order(&env, &order);
        Self::set_release_body_internal(&env, order_id, &response_body);

        DeliveredEvent {
            id: order_id,
            delivered_hash: order.commit_hash,
            payout: Payout::DirectTransfer,
            response_body,
        }
        .publish(&env);

        Ok(())
    }

    pub fn cancel_release(env: Env, order_id: u64) -> Result<(), Error> {
        let info = Self::get_releasing_internal(&env).ok_or(Error::OrderNotFound)?;
        if info.order_id != order_id {
            return Err(Error::WrongStatus);
        }
        if env.ledger().sequence() < info.started_ledger.saturating_add(60) {
            return Err(Error::SlaNotExpired);
        }
        Self::clear_releasing_internal(&env);
        Ok(())
    }

    pub fn refund(env: Env, order_id: u64) -> Result<(), Error> {
        let mut order = Self::load_order(&env, order_id)?;

        if order.status != Status::Locked {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() <= order.sla_deadline {
            return Err(Error::SlaNotExpired);
        }

        if let Some(info) = Self::get_releasing_internal(&env) {
            if info.order_id == order_id {
                Self::clear_releasing_internal(&env);
            }
        }

        let asset = Self::get_asset_internal(&env);
        let contract_addr = env.current_contract_address();

        token::Client::new(&env, &asset).transfer(&contract_addr, &order.payer, &order.amount);

        order.status = Status::Refunded;
        Self::save_order(&env, &order);

        RefundedEvent {
            id: order_id,
            amount: order.amount,
            reason: symbol_short!("sla"),
        }
        .publish(&env);

        Ok(())
    }

    pub fn seller_refund(env: Env, order_id: u64) -> Result<(), Error> {
        let mut order = Self::load_order(&env, order_id)?;
        order.seller.require_auth();

        if order.status != Status::Locked {
            return Err(Error::WrongStatus);
        }

        if let Some(info) = Self::get_releasing_internal(&env) {
            if info.order_id == order_id {
                Self::clear_releasing_internal(&env);
            }
        }

        let asset = Self::get_asset_internal(&env);
        let contract_addr = env.current_contract_address();

        token::Client::new(&env, &asset).transfer(&contract_addr, &order.payer, &order.amount);

        order.status = Status::Refunded;
        Self::save_order(&env, &order);

        RefundedEvent {
            id: order_id,
            amount: order.amount,
            reason: symbol_short!("seller"),
        }
        .publish(&env);

        Ok(())
    }

    pub fn get_order(env: Env, id: u64) -> Option<Order> {
        Self::load_order(&env, id).ok()
    }

    pub fn get_release_body(env: Env, id: u64) -> Option<Bytes> {
        Self::get_release_body_internal(&env, id)
    }

    pub fn next_id(env: Env) -> u64 {
        Self::get_next_id_internal(&env)
    }

    pub fn asset(env: Env) -> Address {
        Self::get_asset_internal(&env)
    }

    pub fn get_releasing(env: Env) -> Option<ReleasingInfo> {
        Self::get_releasing_internal(&env)
    }
}

// ---------------------------------------------------------------------------
// CustomAccountInterface — x402 facilitated release
// ---------------------------------------------------------------------------

#[contractimpl]
impl CustomAccountInterface for DeliveryEscrow {
    type Signature = Val;
    type Error = Error;

    /// CRITICAL: This method MUST NOT emit any contract events.
    /// The x402 facilitator rejects any contract event other than the single
    /// SAC `transfer` event.
    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        _signature: Val,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let info = Self::get_releasing_internal(&env).ok_or(Error::ReleaseNotAuthorized)?;
        let mut order = Self::load_order(&env, info.order_id)?;

        if order.status != Status::Locked {
            return Err(Error::WrongStatus);
        }

        if auth_contexts.is_empty() {
            return Err(Error::ReleaseNotAuthorized);
        }

        let asset = Self::get_asset_internal(&env);
        let contract_addr = env.current_contract_address();
        let expected_fn = Symbol::new(&env, "transfer");

        for i in 0..auth_contexts.len() {
            let ctx = auth_contexts.get_unchecked(i);
            match ctx {
                Context::Contract(cc) => {
                    if cc.contract != asset || cc.fn_name != expected_fn || cc.args.len() != 3 {
                        return Err(Error::ReleaseNotAuthorized);
                    }
                    let from = Address::try_from_val(&env, &cc.args.get_unchecked(0))
                        .map_err(|_| Error::ReleaseNotAuthorized)?;
                    let to = Address::try_from_val(&env, &cc.args.get_unchecked(1))
                        .map_err(|_| Error::ReleaseNotAuthorized)?;
                    let amount = i128::try_from_val(&env, &cc.args.get_unchecked(2))
                        .map_err(|_| Error::ReleaseNotAuthorized)?;

                    if from != contract_addr || to != order.seller || amount != order.amount {
                        return Err(Error::ReleaseNotAuthorized);
                    }
                }
                _ => return Err(Error::ReleaseNotAuthorized),
            }
        }

        order.status = Status::Delivered;
        order.payout = Payout::X402Facilitated;
        Self::save_order(&env, &order);
        Self::clear_releasing_internal(&env);

        Ok(())
    }
}

#[cfg(test)]
mod test;

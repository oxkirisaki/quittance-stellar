# QUITTANCE: SPEC v1 (Stellar Hacks: Full Orbit)

> One-line pitch: **Quittance gives an AI agent a capped, revocable spending key on a Soroban smart account, locks every x402 API payment in a delivery escrow, and turns each purchase into a human-readable receipt that anyone can verify on Stellar testnet.**

- Hackathon: Stellar Hacks: Full Orbit (DoraHacks). $10,000 in XLM, top 10.
- Deadline: 2026-12-29 20:00 UTC = **2026-12-30 03:00 WIB**.
- Rubric: Working product 30%, Innovation 25%, Market fit 25%, Code quality 20%.
- Hard rules: public repo, real testnet deployment with real contract IDs and tx hashes, **zero mocks**, a one-command "How to run", and AGENTS.md. Video is optional.
- Repo name: `quittance-stellar`. Name check on 2026-12-24: GitHub repo search finds 0 repos named "quittance-stellar", and npm has no such package. "Quittance" alone is used by unrelated repos. The name does not collide with Tollgate, Mercury, or Second Credit.

---

## 0. Facts verified on 2026-12-24 (raw sources saved in `research/`)

| Item | Verified value | Source |
|---|---|---|
| x402 on Stellar | v2 only, scheme `exact`, CAIP-2 `stellar:testnet` | coinbase/x402 `specs/schemes/exact/scheme_exact_stellar.md` |
| Headers (v2) | Response `402` + `PAYMENT-REQUIRED` (base64 JSON). Retry with `PAYMENT-SIGNATURE`. Result in `PAYMENT-RESPONSE`, whose `transaction` field is the settlement tx hash | developers.stellar.org facilitator docs + agent CLI guide |
| What the payer signs | A Soroban **auth entry** for exactly one call: `transfer(from=payer, to=payTo, amount)` on the SEP-41 asset. The facilitator sponsors fees | x402 seller-and-agent guide |
| payTo may be a contract | Client destination regex accepts `G…`, `C…` and `M…` | @x402/stellar 2.35.0 source |
| Contract (C) payers | `ClientStellarSigner` "Supports both classic (G) and contract (C) accounts" and has an optional `authorizeEntry` hook "for contract (C) accounts, which the SDK's default authorizeEntry cannot sign for" | @x402/stellar 2.35.0 type definitions |
| Facilitator auth checks | Accepts credential types `sorobanCredentialsAddress` and `sorobanCredentialsAddressV2` only. **Rejects auth entries with sub-invocations** (`..._has_subinvocations`). Treats an entry as signed when its signature is not void | @x402/stellar 2.35.0 facilitator source |
| Public facilitator, no API key | `https://x402.org/facilitator/supported` lists `{x402Version:2, scheme:"exact", network:"stellar:testnet", extra:{areFeesSponsored:true}}` | live curl |
| OZ facilitator | `https://channels.openzeppelin.com/x402/testnet` needs an API key (401 without one). A testnet key is free at `https://channels.openzeppelin.com/testnet/gen` | Built on Stellar facilitator docs |
| Testnet USDC | SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, 7 decimals. Testnet XLM/USDC liquidity exists (order book asks and pool `4cd1f6de…`), so USDC can be bought permissionlessly with a path payment from Friendbot XLM | x402 docs, Horizon testnet |
| Smart accounts 2026 | OpenZeppelin Smart Account uses context rules, signers and policies, including a `spending_limit` policy. **Smart Account Kit** (npm `smart-account-kit` 0.11.1) provides `signAuthEntryWithSigners` "when a third party settles the transaction, such as an x402 facilitator" | developers.stellar.org smart wallets, OZ policies, SAK README |
| CAP-71 delegated auth | Protocol 27. Adds `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES`. The current x402 facilitator does not accept that credential type, so we do not use it | stellar-protocol `cap-0071-01.md` |
| stellar CLI and x402 | "The stellar binary … has no x402 command". Payment happens in agent code through `@x402/stellar` + `@x402/fetch` | agent CLI guide |
| Packages | `@x402/*` 2.35.0, `@stellar/stellar-sdk` 17.5.0, Node 22+ (docs tested Node 24) | npm |
| soroban-sdk | **30.1.0** (2026-12-18), needs rustc >= 1.91 | crates.io |
| Contract access to past events | **None.** In soroban-sdk 30.1.0 / soroban-env-host 30.0.1, event listing exists only in testutils | crate sources |
| stellar-cli | **30.1.0**, needs rustc >= 1.93 to build from source. Prebuilt `stellar-cli-30.1.0-x86_64-unknown-linux-gnu.tar.gz` is available | crates.io, GitHub releases |
| RPC / Horizon / Friendbot | `https://soroban-testnet.stellar.org` (healthy), `https://horizon-testnet.stellar.org`, `https://friendbot.stellar.org` | live curl, SDK defaults |
| Explorer | `https://stellar.expert/explorer/testnet/tx/<hash>`, `https://stellar.expert/explorer/testnet/contract/<id>` | standard |
| Testnet resets | "There are no more resets scheduled for 2026." | developers.stellar.org/docs/networks |

### Design consequences
1. **A stock x402 `exact` payment is a plain SEP-41 `transfer(payer -> payTo)`.** The token does not call the recipient, and a contract cannot read past ledger events. So an escrow that merely *receives* a stock x402 transfer cannot prove on-chain who paid it. Crediting deposits from off-chain event watching would put a trusted party in charge of funds, which is not acceptable.
2. **Decision: the escrow pulls the funds itself.** `DeliveryEscrow.pay(...)` calls `payer.require_auth_for_args(...)` and then `token.transfer(payer, escrow, amount)` in the same invocation. The deposit and the order (seller, request hash, commitment, deadline) are created atomically and attributed correctly. This call is the agent's payment.
3. **Stock x402 `exact` stays in the product, unchanged, as the seller's settlement rail.** The seller keeps a standard `exact` entry with `payTo = seller`, which any ordinary x402 client can pay. **The agent never pays the seller directly.** The agent's smart account pays only the escrow. After a correct delivery, the escrow releases funds to the seller **through a stock x402 `exact` payment**: the escrow acts as the x402 payer to the seller's own settlement route, and the public facilitator settles it. The escrow is a contract, so it authorizes that transfer itself by implementing `CustomAccountInterface::__check_auth`, which allows only `token.transfer(from = escrow, to = order.seller, amount = order.amount)` while that order is being released.
   - Risk: whether the facilitator accepts a contract as payer. **WP0 tests this live.**
   - Fallback if it does not: `deliver_direct` pays the seller with `token.transfer(escrow, seller, amount)`. The seller's route stays stock x402 for ordinary clients. The README must state which path is live.
4. **HTTP framing on the agent leg:** the seller answers an unpaid request with `402` and `PAYMENT-REQUIRED` (base64 JSON, x402 v2 shape). `accepts` contains the stock `exact` entry plus an entry with `scheme: "escrow"`, `network: "stellar:testnet"`, `asset`, `amount`, `payTo: <escrow>`, and `extra: { escrow, seller, commitHash, requestHash, slaSecs }`. The agent retries with `PAYMENT-SIGNATURE` carrying the signed `pay` invocation. The seller submits it and answers with the resource plus `PAYMENT-RESPONSE` carrying the escrow tx hash and `order_id`. The README must describe `escrow` honestly as a Quittance extension scheme on x402 v2, not as stock `exact`.
5. **Delivery guarantee without trusted parties:** the seller commits `sha256(response body)` *before* payment, through the free `/api/commit` route and `extra.commitHash`. Release requires the seller to **publish the response bytes on-chain**, where the contract checks the hash. If the seller never publishes, anyone can trigger a refund after the deadline. The buyer cannot withhold payment after a correct delivery, and the seller cannot get paid without publishing the committed bytes. Residual limitation, to be stated in the README: the chain proves the committed bytes were published, not that the HTTP response reached the agent. The agent checks that separately and records the result on the receipt.
6. **Smart-account policy:** the payer is a `C…` AgentAccount whose `__check_auth` verifies the agent's Ed25519 signature itself and enforces scope and caps. It must not call `require_auth` on the agent, because that would create sub-invocations.

---

## 1. Components

```
quittance-stellar/
  contracts/
    agent-account/        # AgentAccount: smart account (C) with owner + delegated agent key + spending policy
    delivery-escrow/      # DeliveryEscrow: pull-payment lock, SLA commitment, on-chain delivery, refunds, x402 release
  packages/
    seller/               # Express seller: stock x402 exact route + escrow 402 entry + release flow
    agent/                # AI buyer agent CLI: signs with the delegated agent key under policy
    receipts/             # Receipt engine: chain events/tx -> JSON + human-readable text
    viewer/               # Static web viewer (no backend) with stellar.expert links
  scripts/
    setup-testnet.sh      # friendbot, USDC path payment, deploy, init, write deployments/testnet.json
    demo.sh               # ONE command for judges: happy path + SLA-fail refund + policy block + receipts
    verify-receipt.mjs    # independent verifier: recomputes hashes, checks tx + events through RPC
  deployments/testnet.json
  receipts/               # generated receipts (json + txt)
  README.md  AGENTS.md  SPEC.md  LICENSE
```

Roles and keys (all testnet, generated locally, never committed):
- **owner**: the human's key. Admin of AgentAccount. Never given to the agent.
- **agent**: a delegated Ed25519 key held by the agent process. It can authorize only payments that pass the policy.
- **seller**: the API operator account. Registers itself, submits the agent's `pay`, and releases delivery.
- **facilitator**: the public `https://x402.org/facilitator`. Settles stock `exact` payments and sponsors their fees.
- **fee payer**: pays fees for refunds and other permissionless calls. Holds none of the owner's funds.

---

## 2. Contract: `agent-account` (AgentAccount)

A minimal, auditable custom account using classic `Address` credentials. It verifies Ed25519 itself and creates no sub-invocations.

### Types
```rust
#[contracttype] pub struct Policy {
    pub agent_pubkey: BytesN<32>,
    pub token: Address,          // only this SEP-41 asset may be spent (testnet USDC SAC)
    pub escrow: Address,         // the agent may pay only this escrow
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_secs: u64,
    pub agent_expiry: u64,       // unix ts after which the agent key is dead
    pub paused: bool,
}
#[contracttype] pub struct Window { pub start: u64, pub spent: i128 }
#[contracttype] pub enum Role { Owner, Agent }
#[contracttype] pub struct AccountSig { pub role: Role, pub signature: BytesN<64> }
#[contracttype] pub enum DataKey { Owner, Policy, Window }
```
The owner is stored as a `BytesN<32>` Ed25519 public key, so the owner signs as role `Owner` on the account itself. (If simpler, store the owner as an `Address` and use `owner.require_auth()` for admin calls. Pick one in WP1 and keep it consistent.)

### Methods
- `__constructor(owner: BytesN<32>, policy: Policy)`
- `__check_auth(signature_payload: Hash<32>, sig: AccountSig, auth_contexts: Vec<Context>)`
  - `Owner`: `ed25519_verify(owner, payload, sig)`. The owner may authorize anything, including admin calls and withdrawals.
  - `Agent`: `ed25519_verify(policy.agent_pubkey, payload, sig)`, then **every** context must be one of:
    - `policy.escrow.pay(...)` where the `payer` argument equals this account.
    - `policy.token.transfer(from, to, amount)` where `from` equals this account, `to == policy.escrow`, and `0 < amount <= per_tx_cap`. This is the nested transfer performed by `escrow.pay`.
    - Anything else (other tokens, other recipients, direct payment to a seller, `approve`, admin functions) fails with `ScopeViolation`.
  - Agent checks also require `!paused` and `now <= agent_expiry`, plus window accounting: reset the window when `now >= start + window_secs`, then require `spent + amount <= window_cap` and add `amount`. Count each payment once, from the transfer context.
- Admin (owner only): `set_policy(policy)`, `rotate_agent(new_pubkey)`, `pause(bool)`, `withdraw(token, to, amount)`.
- Views: `get_policy()`, `get_window()`, `owner()`.

### Events
`policy_set`, `agent_rotated(new_pubkey)`, `paused(bool)`, `agent_spend(amount, window_spent)`, `withdraw(token, to, amount)`.

### Errors
`1 BadOwnerSignature, 2 BadAgentSignature, 3 AgentExpired, 4 Paused, 5 ScopeViolation, 6 PerTxCapExceeded, 7 WindowCapExceeded, 8 InvalidPolicy`.

### Unit tests (soroban-sdk testutils with real contract code)
1. The owner can withdraw and set the policy.
2. The agent can authorize `escrow.pay`, including the nested SAC transfer to the escrow, within the caps.
3. An agent-authorized transfer to any address other than the escrow fails with `ScopeViolation`.
4. An agent-authorized transfer of another token fails.
5. An amount above `per_tx_cap` fails.
6. Cumulative spend above `window_cap` fails, and succeeds again after the window rolls (ledger timestamp advanced).
7. The agent fails after `agent_expiry` and while paused.
8. The agent cannot call `set_policy`, `rotate_agent`, or `withdraw`.
9. After `rotate_agent`, the old agent key fails.
10. `approve` authorized by the agent fails.

---

## 3. Contract: `delivery-escrow` (DeliveryEscrow, also a custom account for the release leg)

### Types
```rust
#[contracttype] pub enum Status { Locked, Delivered, Refunded }
#[contracttype] pub enum Payout { None, X402Facilitated, DirectTransfer }
#[contracttype] pub struct Order {
    pub id: u64,
    pub payer: Address,             // AgentAccount C address
    pub seller: Address,
    pub asset: Address,
    pub amount: i128,
    pub request_hash: BytesN<32>,   // sha256(method + url + canonical params)
    pub commit_hash: BytesN<32>,    // sha256(response body) committed by the seller BEFORE payment
    pub sla_deadline: u64,
    pub created_at: u64,
    pub status: Status,
    pub payout: Payout,
}
#[contracttype] pub enum DataKey { Asset, NextId, Order(u64), Sellers, Releasing, ReleaseBody(u64) }
```

### Methods
- `__constructor(asset: Address)`
- `register_seller(seller: Address)`: requires `seller.require_auth()`.
- `pay(payer, seller, amount, request_hash, commit_hash, sla_secs) -> u64`
  - `payer.require_auth_for_args((seller, amount, request_hash, commit_hash, sla_secs))`, which binds the signature to these exact terms.
  - Requires a registered seller, `amount > 0`, and `30 <= sla_secs <= 86400`.
  - `token.transfer(payer, escrow, amount)`. Creates the order as `Locked` with `sla_deadline = now + sla_secs`. Emits `locked`.
- `begin_release(order_id, response_body)` (x402 release leg, step 1)
  - Requires `seller.require_auth()`, status `Locked`, `now <= sla_deadline`, body length <= 8192, and `sha256(body) == commit_hash`.
  - Sets `Releasing = order_id` and stores the body. The seller then builds `token.transfer(escrow, seller, amount)`, simulates it to obtain the escrow's auth entry, and sends it as an x402 `exact` payment to its own settlement route. The facilitator settles it, which invokes the escrow's `__check_auth`.
  - Only one release may be in flight at a time (`ReleaseBusy` otherwise).
- `__check_auth(signature_payload, signature, auth_contexts)` (CustomAccountInterface)
  - Allows the call only if `Releasing` names an order that is `Locked`, and every context is `asset.transfer(from = escrow, to = order.seller, amount = order.amount)`.
  - Marks the order `Delivered` with `payout = X402Facilitated`, clears `Releasing`, and emits `delivered(id, commit_hash, payout, body)`.
  - Rejects everything else, so nobody can drain the escrow through its account interface.
  - Open point for WP0/WP2: the facilitator treats an entry as signed when the signature is not void, and simulation must succeed. Confirm the escrow's auth entry passes both.
- `deliver_direct(order_id, response_body)` (fallback release): the same checks as `begin_release`, then `token.transfer(escrow, seller, amount)`, `Delivered`, `payout = DirectTransfer`.
- `cancel_release(order_id)`: clears a stale `Releasing` if the facilitator did not settle within about 60 ledgers.
- `refund(order_id)`: permissionless. Requires `Locked` and `now > sla_deadline`. Returns `amount` to `payer` and sets `Refunded`.
- `seller_refund(order_id)`: the seller admits failure before the deadline. Requires `seller.require_auth()` and `Locked`.
- Views: `get_order(id)`, `next_id()`.

### Events
`locked(id, payer, seller, amount, request_hash, commit_hash, sla_deadline)`, `delivered(id, delivered_hash, payout, response_body)`, `refunded(id, amount, reason)`, `seller_registered(seller)`.

### Errors
`1 SellerNotRegistered, 2 BadAmount, 3 BadSla, 4 OrderNotFound, 5 WrongStatus, 6 CommitmentMismatch, 7 SlaExpired, 8 SlaNotExpired, 9 BodyTooLarge, 10 ReleaseNotAuthorized, 11 ReleaseBusy, 12 Unauthorized`.

### Unit tests
1. `pay` locks funds and records the order. The payer auth is required and bound to the terms.
2. `pay` to an unregistered seller fails.
3. `deliver_direct` with the correct body pays the seller.
4. Delivery with a tampered body fails with `CommitmentMismatch`.
5. Delivery after the deadline fails.
6. `refund` before the deadline fails, and after the deadline returns funds to the payer.
7. `refund` after `Delivered` fails.
8. A non-seller cannot deliver.
9. The escrow `__check_auth` rejects a transfer to anyone other than the order's seller, a wrong amount, and any call while nothing is releasing.
10. Integration: AgentAccount authorizes `pay` through the SAC, then delivery. Second case: `pay`, then `refund`.
11. Agent policy: AgentAccount rejects `pay` above the cap, and rejects a direct SAC transfer to the seller.

---

## 4. Off-chain architecture

### 4.1 Seller (`packages/seller`)
- Express. Stock x402 through `paymentMiddleware` from `@x402/express`, `x402ResourceServer` with `HTTPFacilitatorClient({ url: "https://x402.org/facilitator" })`, and `ExactStellarScheme` from `@x402/stellar/exact/server`.
- Routes:
  - `GET /api/commit?city=…`: **free**. Returns `{ request_hash, commit_hash, sla_secs, seller, escrow }`, where `commit_hash = sha256(exact bytes the paid route will return)`. Responses are deterministic: derived from the request plus a fixed dataset committed in the repo.
  - `GET /api/quote?city=…`: paid, e.g. 0.01 USDC. The 402 lists the stock `exact` entry (`payTo = seller`) and the `escrow` entry.
  - `GET /api/quote-bad?city=…`: paid. Demonstrates SLA failure by returning a body that differs from its commitment. It still uses real testnet transactions and is labelled as a failure-path demo.
  - `GET /api/settle/:order_id`: the seller's own stock x402 `exact` route (`payTo = seller`), paid by the escrow during release.
- On an `escrow` retry, the seller simulates and submits the signed `pay` invocation (seller pays the fee), waits for confirmation, and returns the resource with `PAYMENT-RESPONSE` containing the escrow tx hash and `order_id`.
- Release when the body is correct: `begin_release`, then the escrow pays `/api/settle/:order_id` through stock x402 `exact`, then the facilitator settles. Fallback: `deliver_direct`.

### 4.2 Agent buyer (`packages/agent`)
`quittance buy --url <seller>/api/quote?city=jakarta --reason "user asked for weather risk for shipment"`
1. `GET /api/commit` to get the seller's commitment.
2. Check the local policy mirror (caps, allowed seller). The chain enforces the same policy.
3. Request the paid route, receive `402 PAYMENT-REQUIRED`, and choose the `escrow` entry.
4. Build `escrow.pay`, simulate it, and sign the AgentAccount auth entry with the **agent key** as `AccountSig { role: Agent, signature }`.
5. Retry with `PAYMENT-SIGNATURE`. The escrow pulls USDC from the smart account and locks it.
6. Read `order_id` and the escrow tx hash from `PAYMENT-RESPONSE`.
7. Wait for `delivered` or the deadline. Compare `sha256(http body)` with `commit_hash` and with the on-chain delivered body.
8. Write the receipt. If the SLA failed and the deadline passed, call `refund` and record it.
- Other commands: `quittance policy`, `quittance orders`, `quittance refund <id>`. Demo flag: `--scenario happy|sla-fail|over-cap|wrong-recipient`.

### 4.3 Receipt engine and viewer
- `receipts/<order_id>.json`: order id, agent account, agent key fingerprint, seller, URL, **reason** (the human "why"), amount in USDC, lock tx, release or refund tx, release path (x402 or direct), commit hash, delivered hash, HTTP body hash, SLA result (`PASS`, `FAIL-REFUNDED`, `BLOCKED-BY-POLICY`), timestamps, explorer links.
- `receipts/<order_id>.txt`, a human-readable slip:
  ```
  QUITTANCE #3                 SLA: PASS
  Bought : GET /api/quote?city=jakarta
  Why    : user asked for weather risk for shipment
  Paid   : 0.01 USDC (locked in escrow, released on verified delivery)
  Payer  : C... (smart account) via delegated agent key
  Lock   : https://stellar.expert/explorer/testnet/tx/<hash>
  Release: https://stellar.expert/explorer/testnet/tx/<hash>  (x402 exact)
  Commit : 4f1c...   Delivered: 4f1c...   Match: yes
  ```
- `verify-receipt.mjs <receipt.json>` fetches the transactions and events from RPC, recomputes the hashes, and prints `VERIFIED` or `MISMATCH`.
- Viewer: a static `index.html` with no backend that lists receipts and shows each slip with links.

---

## 5. Judge verification: one command

```bash
git clone https://github.com/oxkirisaki/quittance-stellar && cd quittance-stellar
./scripts/demo.sh
```
`demo.sh` must:
1. Check Node 22+ and install npm dependencies. Judges do not need Rust or the Stellar CLI, because the demo uses the predeployed contract IDs in `deployments/testnet.json`. `--redeploy` builds and deploys if the CLI is present.
2. Create fresh testnet keys and fund the fee payer and seller with Friendbot. Fund AgentAccount with testnet USDC: the fee payer opens a USDC trustline, buys USDC with a path payment from XLM, and transfers it to the C address.
3. Start the seller locally.
4. Scenario A, happy path: buy (escrow lock), deliver (release to the seller). Print the receipt.
5. Scenario B, SLA failure: the seller returns a body that does not match its commitment, so it cannot deliver. After the short demo `sla_secs` (about 60 s), `refund` runs and the receipt shows `FAIL-REFUNDED`.
6. Scenario C, policy block: the agent attempts a payment above `per_tx_cap`, or a direct payment to the seller. The chain rejects it, and the receipt shows `BLOCKED-BY-POLICY` with the contract error.
7. Run `verify-receipt.mjs` on all receipts and print explorer links and contract IDs.

The README "How to run" is the same two lines. `AGENTS.md` explains the layout, commands, invariants (zero mocks, testnet only), and how to redeploy.

---

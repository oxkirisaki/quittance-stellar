# Security Policy & Threat Model — Quittance (`Stellar Testnet`)

This document describes Quittance's trust boundary, smart-contract invariants, and **honest internal audit findings** prior to any Mainnet deployment.

> **Audit Status:** Unaudited hackathon smart contracts (`AgentAccount` + `DeliveryEscrow`) deployed and verified live on **Stellar Testnet**. Do **not** hold production Mainnet funds without an independent external audit.

---

## 1. Trust Boundary & Key Separation

| Actor | Credential | Privileges | Blast Radius if Compromised |
| :--- | :--- | :--- | :--- |
| **Account Owner** | Ed25519 (`Role::Owner`) | Set policy, rotate agent key, pause/unpause, withdraw funds | Full control of the `AgentAccount` smart account (never shared with the agent) |
| **AI Buyer Agent** | Delegated Ed25519 (`Role::Agent`) | Authorize **only** `DeliveryEscrow.pay(self, ...)` + matching `USDC.transfer(self -> escrow, <= per_tx_cap)` while `!paused`, `now <= agent_expiry`, and rolling `window_spent + amount <= window_cap` | Strictly bounded to one escrow, one asset (USDC), one window cap; **zero** direct-transfer, `approve`, or admin power |
| **API Seller** | Ed25519 | Register seller, submit signed `pay`, call `begin_release` with committed bytes (`sha256(body) == commit_hash`), or `seller_refund` | Cannot unlock funds without publishing committed bytes before `sla_deadline` |
| **x402 Facilitator** | Public `https://x402.org/facilitator` | Sponsors fees & settles stock `x402 v2` `exact` release transfer **from `DeliveryEscrow` to `order.seller`** | Strictly gated by `DeliveryEscrow::__check_auth` (exact asset, seller, and amount while `Releasing` is open) |

---

## 2. On-Chain Invariants & Error Matrix

### `AgentAccount` (`contracts/agent-account/src/lib.rs`)
| Error | Code | Enforced At | Purpose |
| :--- | :---: | :--- | :--- |
| `BadOwnerSignature` | `#1` | `__check_auth` (enum ABI) | Invalid owner Ed25519 auth traps via `ed25519_verify` |
| `BadAgentSignature` | `#2` | `__check_auth` (enum ABI) | Invalid agent Ed25519 auth traps via `ed25519_verify` |
| `AgentExpired` | `#3` | `__check_auth` (`Role::Agent`) | Blocks delegated key when `now > policy.agent_expiry` |
| `Paused` | `#4` | `__check_auth` (`Role::Agent`) | Owner kill-switch immediately blocks all agent spends |
| `ScopeViolation` | `#5` | `__check_auth` (`Role::Agent`) | Blocks non-escrow recipients, wrong token, `approve`, admin calls, empty contexts, or `amount <= 0` |
| `PerTxCapExceeded` | `#6` | `__check_auth` (`Role::Agent`) | Blocks any single `transfer` above `policy.per_tx_cap` (live proven in Scenario B) |
| `WindowCapExceeded` | `#7` | `__check_auth` (`Role::Agent`) | Rolling window cap enforcement with `checked_add` and `saturating_add` |
| `InvalidPolicy` | `#8` | `__constructor` / `set_policy` | Rejects `per_tx_cap <= 0`, `window_cap < per_tx_cap`, or `window_secs == 0` |

### `DeliveryEscrow` (`contracts/delivery-escrow/src/lib.rs`)
| Error | Code | Enforced At | Purpose |
| :--- | :---: | :--- | :--- |
| `SellerNotRegistered` | `#1` | `pay()` | Rejects payments to unregistered sellers |
| `BadAmount` | `#2` | `pay()` | Rejects `amount <= 0` |
| `BadSla` | `#3` | `pay()` | Bounds `sla_secs` to `30..=86400` |
| `OrderNotFound` | `#4` | `load_order()` / `cancel_release()` | Missing order or release guard |
| `WrongStatus` | `#5` | `validate_delivery()` / `refund*()` / `__check_auth` | Prevents double delivery, double refund, or refund after delivery |
| `CommitmentMismatch` | `#6` | `validate_delivery()` | Blocks release when `sha256(response_body) != order.commit_hash` |
| `SlaExpired` | `#7` | `validate_delivery()` | Blocks late seller delivery after `sla_deadline` |
| `SlaNotExpired` | `#8` | `refund()` / `cancel_release()` | Blocks premature refund or premature release cancel (`+60` ledgers) |
| `BodyTooLarge` | `#9` | `validate_delivery()` | Caps on-chain published body at `8,192` bytes |
| `ReleaseNotAuthorized` | `#10` | `__check_auth` | Blocks any escrow transfer when nothing is releasing, wrong asset/seller/amount, or non-transfer call |
| `ReleaseBusy` | `#11` | `begin_release()` | Serializes x402 facilitated release (one in flight at a time) |
| `Unauthorized` | `#12` | Reserved ABI | Seller/payer auth enforced via Soroban `require_auth` |

---

## 3. Honest Internal Audit Findings

| ID | Severity | Finding | Status / Mitigation |
| :--- | :---: | :--- | :--- |
| **`QT-F01`** | **Medium** | `DeliveryEscrow::__check_auth` (`lib.rs:474`) checks active `Releasing` state and exact `(asset, order.seller, order.amount)`, but does **not** enforce a `started_ledger` expiry inside `__check_auth` itself (expiry is checked in `cancel_release`) and relies on single-asset storage (`DataKey::Asset`) rather than comparing `order.asset == asset`. | **Documented (preserving live Testnet contract ABI & tx proof `1c8baff8…`).** Safe today because `DeliveryEscrow` holds one immutable `Asset` and only one release may be active at a time. **v2 Fix:** check `order.asset == asset` and reject stale `started_ledger` inside `__check_auth`. |
| **`QT-F02`** | **Low** | `DeliveryEscrow::pay` (`lib.rs:270, 287`) uses `created_at + sla_secs` and `id + 1` rather than explicit `checked_add` (whereas `AgentAccount` uses `checked_add`/`saturating_add`). | Practically unreachable (`sla_secs <= 86400`, `u64` IDs, `overflow-checks = true` in release profile). Upgrade to `checked_add` in v2. |
| **`QT-F03`** | **Low** | `scripts/verify-receipt.mjs` validates against `deployments/testnet.json`, which holds the canonical deployment (`CDSCPBWD…`/`CC5UD6AU…`), while recorded demo receipts in `docs/receipts/` came from the fresh demo run (`CAY4VKA6…`/`CDUOLSJI…`). | **Mitigated offline in `mcp/quittance-mcp-server.mjs`** (`quittance_verify_receipt_offline`), which independently verifies Ed25519 signature, hash commitments, and policy math directly from any receipt file with zero `.keys/` dependency. |
| **`QT-F04`** | **Info** | `AgentAccount::withdraw` (`lib.rs:214`) forwards directly to `token.transfer` without explicitly checking `amount > 0` (owner-only; SAC rejects invalid amounts). | Owner-trusted action; SAC enforces transfer validity. |

---

## 4. Reporting Security Issues
Please open a private security advisory or contact `@oxkirisaki` on GitHub before public disclosure.

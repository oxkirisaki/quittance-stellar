# AGENTS.md

Guide for AI agents and reviewers working on Quittance.

## Invariants

- **Testnet only.** Never point scripts at pubnet.
- **Zero mocks** in the demo path. Every payment, release and refund is a real Stellar testnet transaction.
- **Never commit or print secrets.** Keys live in `.keys/` (gitignored, mode 0600) or in environment variables `QUITTANCE_<ROLE>_SECRET`. `deployments/*.json` contain only public keys, contract IDs and tx hashes.
- The **owner key** is never used by the agent process. The agent signs only with the delegated agent key, as `AccountSig { role: Agent }`.

## Layout

| Path | Purpose |
|---|---|
| `contracts/agent-account` | Smart account. `__check_auth` verifies Ed25519 and enforces scope, per-tx cap, window cap, expiry, pause. |
| `contracts/delivery-escrow` | Pull-payment escrow, seller commitment, x402 release via `__check_auth`, `deliver_direct` fallback, refunds. |
| `server/seller.mjs` | x402 seller. `/api/commit`, `/api/quote`, `/api/quote-bad`, `/api/settle/:order_id`, `/api/order/:id`, static viewer. |
| `cli/agent.mjs` | `policy`, `buy --scenario happy\|over-cap\|sla-fail`. Writes receipts. |
| `scripts/setup-testnet.mjs` | Fresh deployment written to `deployments/runtime.json` (gitignored). |
| `scripts/verify-receipt.mjs` | Verifies receipts against live RPC. Exit 0 = VERIFIED. |
| `web/index.html` | Static viewer. |

## Commands

```bash
./scripts/demo.sh                 # full demo
cargo test                        # 21 contract unit tests (needs Rust >= 1.93 and wasm32v1-none)
stellar contract build            # rebuild wasm
node scripts/verify-receipt.mjs --all
```

## Notes for changes

- `DeliveryEscrow.__check_auth` must not emit events: the x402 facilitator rejects payments whose simulation emits any contract event other than the single SAC `transfer`.
- `DeliveryEscrow.pay` uses `payer.require_auth()`, binding the payer authorization to all arguments.
- Order ids are `u64`; amounts are `i128`. Enum values decode to single-element arrays in the JS SDK.
- If the facilitator ever rejects contract payers, `deliver_direct` is the fallback release path.

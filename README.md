# Quittance

**A capped, revocable spending key for AI agents, a delivery escrow for every x402 API payment, and a human-readable receipt anyone can verify on Stellar testnet.**

[![Quittance CI (Soroban Rust + MCP Server)](https://github.com/oxkirisaki/quittance-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/oxkirisaki/quittance-stellar/actions/workflows/ci.yml)
[![Live Receipt Viewer](https://img.shields.io/badge/Live%20Viewer-GitHub%20Pages-10B981)](https://oxkirisaki.github.io/quittance-stellar/)

**Live receipt viewer:** https://oxkirisaki.github.io/quittance-stellar/ — inspect all three demo receipts and verify them live against Stellar Testnet RPC from your browser.

**Demo video (2m 11s):** https://youtu.be/93JifSdvPSY

![Quittance Receipt Viewer — Scenario 01 Happy Path (VERIFIED 14/14)](docs/01-happy-path.png)

*Three live-verified Stellar Testnet scenarios — Happy Path `x402_facilitated` (`14/14`), Policy Guardrail `#6 PerTxCapExceeded` (`8/8`), and Non-Delivery Refund (`11/11`).*

![Quittance Scenario 02 — Policy Guardrail Blocked On-Chain (VERIFIED 8/8)](docs/02-policy-guardrail.png)

![Quittance Scenario 03 — Non-Delivery Refund (VERIFIED 11/11)](docs/03-non-delivery-refund.png)

Quittance is an entry for **Stellar Hacks: Full Orbit** (DoraHacks). It runs entirely on **Stellar Testnet** with real transactions. Nothing in the demo path is mocked.

## Why Quittance

AI agents that buy APIs over [x402](https://x402.org) need two guarantees:

1. **The owner stays in control.** The agent holds only a delegated key. The owner's `AgentAccount` smart account enforces, on-chain, what that key may pay for: one asset (testnet USDC), one destination (the `DeliveryEscrow`), a per-transaction cap, a rolling window cap, an expiry, and a pause switch.
2. **The agent does not pay for undelivered or wrong data.** Every purchase is locked in `DeliveryEscrow`. The seller commits to `sha256(response)` *before* payment and must publish the response bytes on-chain to be paid. If the seller does not deliver before the SLA deadline, anyone can refund the payer.

After a correct delivery, the escrow pays the seller **through a stock x402 v2 `exact` payment in which the escrow contract itself is the payer**, settled by the public facilitator `https://x402.org/facilitator`. Each purchase produces a signed, human-readable receipt with explorer links.

## Architecture

```mermaid
flowchart LR
  Owner["Owner key<br/>(never given to the agent)"] -->|sets policy| AA["AgentAccount (C…)<br/>custom account + spending policy"]
  Agent["Agent process<br/>(delegated Ed25519 key)"] -->|"signs AccountSig{role: Agent}"| AA
  Agent -->|"HTTP 402 / PAYMENT-SIGNATURE<br/>(Quittance 'escrow' scheme)"| Seller["Express seller<br/>stock x402 exact + escrow entry"]
  Seller -->|"submit escrow.pay"| ESC["DeliveryEscrow (C…)"]
  AA -->|"USDC pulled and locked"| ESC
  Seller -->|"begin_release + publish response bytes"| ESC
  ESC -->|"stock x402 exact, payer = escrow"| FAC["x402.org facilitator"]
  FAC -->|"settles USDC to seller"| Seller
  ESC -.->|"SLA expired: refund"| AA
  Seller --> R["Receipt engine<br/>JSON + text slip + viewer"]
```

### Flow (happy path)

1. Agent calls the free `GET /api/commit` and learns the seller's `commit_hash`.
2. Agent requests `GET /api/quote`. The seller answers `402` with `PAYMENT-REQUIRED` listing a stock `exact` entry (for ordinary x402 clients) and a Quittance `escrow` entry.
3. Agent builds `DeliveryEscrow.pay(...)`, simulates it, and signs the `AgentAccount` authorization entry with the **delegated agent key**.
4. Agent retries with `PAYMENT-SIGNATURE`. The seller submits it; the escrow pulls USDC from the smart account and records the order atomically.
5. Seller calls `begin_release`, publishing the committed response bytes, then pays its own stock x402 `exact` route `/api/settle/:order_id` with the **escrow contract as payer**. The facilitator verifies and settles; the escrow's `__check_auth` allows only `USDC.transfer(escrow → order.seller, order.amount)` while that release is open.
6. The agent checks that `sha256(HTTP body)` equals the commitment and the on-chain published body, then writes the receipt.

The `escrow` scheme is a Quittance extension on x402 v2 framing. It is **not** stock `exact`. The stock `exact` scheme is used unchanged for seller settlement.

## Live deployment (Stellar Testnet)

Canonical deployment (`deployments/testnet.json`):

| Item | ID | Explorer |
|---|---|---|
| AgentAccount | `CDSCPBWD3KI75ESP3VPDRHLLF3RWK22M66T2GYFL6GR3TOFRPPAHYAHB` | [contract](https://stellar.expert/explorer/testnet/contract/CDSCPBWD3KI75ESP3VPDRHLLF3RWK22M66T2GYFL6GR3TOFRPPAHYAHB) |
| DeliveryEscrow | `CC5UD6AU6JBORNWZPSXGLTQSQPKMPAPKTW2VJYSRGJAHVVNF25634IFK` | [contract](https://stellar.expert/explorer/testnet/contract/CC5UD6AU6JBORNWZPSXGLTQSQPKMPAPKTW2VJYSRGJAHVVNF25634IFK) |
| USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | [contract](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

WP0 proof that the public facilitator accepts a contract payer: [settlement tx 2455faeb…](https://stellar.expert/explorer/testnet/tx/2455faebd3c4011cc804d4e862faf380751c5211d43d1569a04bc46c1b880ae9).

The one-command demo creates its **own fresh deployment** (fresh keys in `.keys/`, gitignored) so anyone can run it without our keys. The demo run recorded in this repo used:

| Item | ID | Explorer |
|---|---|---|
| AgentAccount | `CAY4VKA6OBQBGLFVS3VDZJOHKE6MUDNZ6AHJ37UVBRYM7GPXXBLMQN6O` | [contract](https://stellar.expert/explorer/testnet/contract/CAY4VKA6OBQBGLFVS3VDZJOHKE6MUDNZ6AHJ37UVBRYM7GPXXBLMQN6O) |
| DeliveryEscrow | `CDUOLSJIEO2AM4J3ULKOAV6S5HHTCFF7TWU2LV5HNFFCFOYQYHNXVLWQ` | [contract](https://stellar.expert/explorer/testnet/contract/CDUOLSJIEO2AM4J3ULKOAV6S5HHTCFF7TWU2LV5HNFFCFOYQYHNXVLWQ) |

### Demo run transactions

| Scenario | Step | Transaction |
|---|---|---|
| A — happy path (order #4) | escrow lock, signed by delegated agent key | [352d9179…](https://stellar.expert/explorer/testnet/tx/352d9179065b56c1b1379222dceb877f7f482397ea3da65485bbaeb0f66f4b10) |
| A — happy path | seller `begin_release` (publishes committed bytes) | [f9c50631…](https://stellar.expert/explorer/testnet/tx/f9c5063176b14ffaf61ddf668a790ef501a7539a1e77237f0fe50e184a7b8a24) |
| A — happy path | x402 `exact` release, payer = escrow, settled by facilitator | [1c8baff8…](https://stellar.expert/explorer/testnet/tx/1c8baff821815995c5ffbca27d808c7d2652ce31a1f504a2795c3f8152a5355a) |
| B — policy guardrail | over-cap payment (0.2 USDC > 0.1 USDC cap) rejected by `AgentAccount.__check_auth` with `#6 PerTxCapExceeded`; no funds moved | no ledger transaction (rejected before inclusion; diagnostics recorded in the receipt) |
| C — non-delivery refund (order #5) | escrow lock | [1750b3d1…](https://stellar.expert/explorer/testnet/tx/1750b3d1c0b71a21c22c77e0e4ac76ed7c891156f15472243ec183827966532b) |
| C — non-delivery refund | permissionless `refund` after SLA deadline, funds returned to AgentAccount | [486efb66…](https://stellar.expert/explorer/testnet/tx/486efb6640b2b13fdb1271eed12a6986d9637dcc5f369da2dfb430170ada0297) |

## How to run

Requires Node.js 22+ and internet access to Stellar Testnet and `https://x402.org/facilitator`. Rust and the Stellar CLI are **not** required (compiled WASM is committed in `contracts/wasm/`).

```bash
git clone https://github.com/oxkirisaki/quittance-stellar && cd quittance-stellar
./scripts/demo.sh
```

`demo.sh` installs npm dependencies, creates and funds fresh testnet accounts, deploys both contracts (first run only), starts the local seller, runs scenarios A, B and C, verifies every receipt against live RPC, writes `receipts/demo-output.log`, and stops the seller. Use `./scripts/demo.sh --fresh` to redeploy.

Individual steps:

```bash
npm install
node scripts/setup-testnet.mjs            # keys, funding, deploy, register seller
node server/seller.mjs                     # seller + receipt viewer on http://127.0.0.1:4021/
node cli/agent.mjs policy
node cli/agent.mjs buy --scenario happy --reason "user asked for market risk brief for jakarta"
node cli/agent.mjs buy --scenario over-cap
node cli/agent.mjs buy --scenario sla-fail
node scripts/verify-receipt.mjs receipts/latest-receipt.json
node scripts/verify-receipt.mjs --all
```

Open the viewer at <http://127.0.0.1:4021/> while the seller is running.

## Test results

- `cargo test`: **21/21 passed** — `agent-account` 10/10, `delivery-escrow` 11/11 (includes AgentAccount + SAC + escrow integration tests).
- `npm run test:sdk`: **6/6 passed** — independent offline Ed25519 + hash verification of all 3 real Testnet receipts (`happy-4.json`, `over-cap-blocked.json`, `sla-fail-5.json`), tamper rejection, and a real spawned stdio **MCP Server** integration test.
- `./scripts/demo.sh` live on Stellar Testnet: Scenario A `SLA: PASS` with `payout = X402Facilitated`, Scenario B `BLOCKED-BY-POLICY` (`AgentAccount #6 PerTxCapExceeded`), Scenario C `FAIL-REFUNDED`. `verify-receipt.mjs --all`: **ALL RECEIPTS VERIFIED**, exit code 0.

## MCP Server (Claude Desktop / Cursor / Antigravity)

Quittance ships a zero-extra-dependency **read-only stdio MCP Server** (`mcp/quittance-mcp-server.mjs`) so any AI agent or auditor can inspect and independently verify x402 delivery-escrow receipts without secret keys:

```bash
npm run mcp
```

Copy [`mcp/mcp-config.example.json`](./mcp/mcp-config.example.json) into your MCP host config. Exposed tools:
- `quittance_list_receipts` — list recorded x402 demo receipts (`happy-4`, `over-cap-blocked`, `sla-fail-5`)
- `quittance_get_receipt` — read full signed JSON receipt, hashes, explorer links, and human reason
- `quittance_verify_receipt_offline` — independently verify delegated agent Ed25519 signature, SHA-256 commitments, and policy/SLA invariants
- `quittance_get_deployment` — canonical Stellar Testnet contract IDs, USDC SAC, and WP0 proof transaction

## Security Policy & Threat Model

See [`SECURITY.md`](./SECURITY.md) for the complete trust boundary, all 20 error invariants (`AgentAccount #1–#8` + `DeliveryEscrow #1–#12`), and **honest internal audit findings** (`QT-F01`–`QT-F04`).

## Repository layout

```
contracts/agent-account/     AgentAccount smart account (owner + delegated agent key + policy)
contracts/delivery-escrow/   DeliveryEscrow (pull lock, commitment, x402 release, refunds)
contracts/wasm/              compiled wasm32v1-none artifacts used by setup
src/lib/stellar.mjs          shared Stellar helpers (keys, simulation, custom-account auth signing)
server/seller.mjs            Express seller: commit, 402 escrow entry, release, stock x402 settle route
cli/agent.mjs                agent CLI + receipt engine
scripts/setup-testnet.mjs    fresh testnet deployment
scripts/demo.sh              one-command demo
scripts/verify-receipt.mjs   independent receipt verifier
mcp/quittance-mcp-server.mjs zero-dep stdio MCP server (4 read-only verifier tools)
tests/quittance-mcp.test.mjs 6 offline receipt-verifier & spawned stdio MCP tests
SECURITY.md                  threat model, 20 error invariants & honest audit findings
web/index.html               static receipt viewer
deployments/testnet.json     canonical deployment (public data only)
receipts/                    receipts from the recorded demo run
```

## Limitations

- The chain proves the seller published the committed bytes, not that the HTTP response reached the agent. The agent checks the HTTP body separately and records the result on the receipt.
- The policy-block scenario is proven by the contract error surfaced by testnet RPC simulation of the signed transaction (`AgentAccount #6 PerTxCapExceeded`) plus unchanged balances; RPC does not include a rejected transaction in a ledger, so there is no transaction hash for it.
- Testnet only.

## License

MIT

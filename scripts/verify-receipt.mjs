#!/usr/bin/env node
/**
 * verify-receipt.mjs — independently verify Quittance receipts against live Stellar Testnet.
 *
 * Usage:
 *   node scripts/verify-receipt.mjs receipts/latest-receipt.json
 *   node scripts/verify-receipt.mjs --all      # latest receipt of every demo scenario
 *
 * Checks: agent-key ed25519 signature, contract IDs, every referenced tx is SUCCESS on RPC,
 * escrow order state, response/commitment hashes, delegated agent pubkey vs on-chain policy.
 * Exit code 0 = VERIFIED, 1 = MISMATCH.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { ROOT, loadDeployments, rpcServer, simulateRead, u64, sha256 } from "../src/lib/stellar.mjs";

const enumName = (v) => (Array.isArray(v) ? v[0] : v);
const hex = (v) => (v == null ? null : typeof v === "string" ? v : Buffer.from(v).toString("hex"));

function line(ok, msg) {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${msg}`);
  return ok;
}

async function txStatus(server, hash) {
  for (let i = 0; i < 3; i++) {
    const r = await server.getTransaction(hash);
    if (r.status !== "NOT_FOUND") return r;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return { status: "NOT_FOUND" };
}

async function verifyOne(file) {
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  const receipt = JSON.parse(fs.readFileSync(abs, "utf8"));
  const d = loadDeployments();
  const server = rpcServer();
  const agentAccountId = receipt.contracts.agentAccount.id;
  const escrowId = receipt.contracts.deliveryEscrow.id;
  const reader = d.accounts?.seller || d.accounts?.deployer;
  let ok = true;

  console.log(`\n=== Verifying ${path.relative(ROOT, abs)} (scenario=${receipt.scenario}, SLA=${receipt.sla}) ===`);

  // 1. signature
  const { signature, ...unsigned } = receipt;
  let sigOk = false;
  try {
    sigOk =
      signature?.algorithm === "ed25519" &&
      signature.signer === receipt.authorization.agentPublicKey &&
      StellarSdk.Keypair.fromPublicKey(signature.signer).verify(
        Buffer.from(JSON.stringify(unsigned)),
        Buffer.from(signature.value, "hex"),
      );
  } catch {}
  ok = line(sigOk, `ed25519 receipt signature by delegated agent key ${signature?.signer}`) && ok;

  // 2. contracts
  const depAgent = d.contracts.agentAccount.contractId;
  const depEscrow = d.contracts.deliveryEscrow.contractId;
  ok = line(agentAccountId === depAgent, `AgentAccount ${agentAccountId} matches deployments`) && ok;
  ok = line(escrowId === depEscrow, `DeliveryEscrow ${escrowId} matches deployments`) && ok;

  // 3. transactions
  for (const [name, tx] of Object.entries(receipt.transactions || {})) {
    if (!tx || !tx.hash) continue;
    const r = await txStatus(server, tx.hash);
    ok = line(r.status === "SUCCESS", `${name} tx ${tx.hash} -> ${r.status}${r.ledger ? " (ledger " + r.ledger + ")" : ""}`) && ok;
  }

  // 4. policy / agent key
  const policy = await simulateRead(reader, agentAccountId, "get_policy", []);
  ok = line(hex(policy.agent_pubkey) === receipt.authorization.agentPubkeyHex, `delegated agent pubkey ${hex(policy.agent_pubkey).slice(0, 16)}… matches on-chain policy`) && ok;
  ok = line(policy.escrow === escrowId, "on-chain policy scopes the agent to this DeliveryEscrow") && ok;

  // 5. scenario specifics
  if (receipt.sla === "PASS") {
    const order = await simulateRead(reader, escrowId, "get_order", [u64(receipt.orderId)]);
    ok = line(order && enumName(order.status) === "Delivered", `escrow order #${receipt.orderId} status = ${order ? enumName(order.status) : "missing"}`) && ok;
    ok = line(order && enumName(order.payout) === "X402Facilitated", `order payout = ${order ? enumName(order.payout) : "missing"} (released by escrow via stock x402 exact)`) && ok;
    ok = line(order && hex(order.commit_hash) === receipt.hashes.commitHash, "on-chain commit_hash equals receipt commitHash") && ok;
    ok = line(order && String(order.amount) === String(receipt.purchase.amountStroops), `on-chain amount ${order?.amount} equals receipt amount`) && ok;
    ok = line(order && order.payer === agentAccountId, "order payer is the AgentAccount smart account") && ok;
    const body = await simulateRead(reader, escrowId, "get_release_body", [u64(receipt.orderId)]);
    const delivered = body ? sha256(Buffer.from(body)).toString("hex") : null;
    ok = line(delivered === receipt.hashes.commitHash, `sha256(on-chain published response) = ${delivered?.slice(0, 16)}… matches commitment`) && ok;
    ok = line(receipt.hashes.httpBodyHash === receipt.hashes.commitHash, "HTTP response received by the agent matches commitment") && ok;
    ok = line(Boolean(receipt.transactions.lock?.hash && receipt.transactions.release?.hash), "lock and release transactions recorded") && ok;
    ok = line(receipt.releasePath === "x402_facilitated", `release path = ${receipt.releasePath}`) && ok;
  } else if (receipt.sla === "FAIL-REFUNDED") {
    const order = await simulateRead(reader, escrowId, "get_order", [u64(receipt.orderId)]);
    ok = line(order && enumName(order.status) === "Refunded", `escrow order #${receipt.orderId} status = ${order ? enumName(order.status) : "missing"}`) && ok;
    ok = line(receipt.hashes.httpBodyHash !== receipt.hashes.commitHash, "HTTP response did NOT match the seller commitment (SLA failure)") && ok;
    ok = line(Boolean(receipt.transactions.lock?.hash && receipt.transactions.refund?.hash), "lock and refund transactions recorded") && ok;
  } else if (receipt.sla === "BLOCKED-BY-POLICY") {
    const amt = BigInt(receipt.purchase.amountStroops);
    const cap = BigInt(policy.per_tx_cap);
    ok = line(amt > cap, `attempted ${amt} stroops > on-chain per-tx cap ${cap} stroops`) && ok;
    ok = line(/PerTxCapExceeded/.test(receipt.rejection?.contractError || ""), `rejected by ${receipt.rejection?.contractError}`) && ok;
    if (receipt.balances) {
      ok = line(receipt.balances.agentAccountBefore === receipt.balances.agentAccountAfter, `AgentAccount balance unchanged (${receipt.balances.agentAccountBefore} stroops)`) && ok;
    }
    ok = line(!receipt.transactions.lock, "no funds were locked") && ok;
  } else {
    ok = line(false, `unknown SLA value ${receipt.sla}`) && ok;
  }

  console.log(ok ? `  => VERIFIED` : `  => MISMATCH`);
  return ok;
}

async function main() {
  const args = process.argv.slice(2);
  let files;
  if (args.includes("--all")) {
    files = ["receipts/latest-receipt.json", "receipts/latest-over-cap.json", "receipts/latest-sla-fail.json"].filter((f) =>
      fs.existsSync(path.join(ROOT, f)),
    );
  } else {
    files = [args.find((a) => !a.startsWith("--")) || "receipts/latest-receipt.json"];
  }
  let all = true;
  for (const f of files) {
    const ok = await verifyOne(f);
    all = all && ok;
  }
  console.log(all ? "\nALL RECEIPTS VERIFIED" : "\nVERIFICATION FAILED");
  process.exit(all ? 0 : 1);
}

main().catch((e) => {
  console.error("verifier error:", e.message);
  process.exit(1);
});

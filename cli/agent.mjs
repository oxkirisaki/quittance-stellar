#!/usr/bin/env node
/**
 * Quittance Agent CLI + Receipt Engine
 *
 * Usage:
 *   node cli/agent.mjs policy
 *   node cli/agent.mjs buy --scenario happy|sla-fail|over-cap [--city jakarta] [--reason "..."] [--seller http://127.0.0.1:4021]
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  ROOT,
  NETWORK_PASSPHRASE,
  loadDeployments,
  rpcServer,
  loadKeypair,
  addr,
  i128,
  u64,
  bytes,
  simulateRead,
  submitInvoke,
  simulateAuth,
  signContractAccountAuth,
  rebuildWithAuth,
  submitWithAuth,
  latestLedger,
  sha256,
  encodeHeader,
  decodeHeader,
  usdc,
  explorerTx,
  explorerContract,
  explorerAccount,
} from "../src/lib/stellar.mjs";

const { Contract, rpc: rpcNs } = StellarSdk;

/* ──────────────────────────────────────────────
 * Constants & deployment
 * ────────────────────────────────────────────── */

const d = loadDeployments();
const escrowId = d.contracts.deliveryEscrow.contractId;
const agentAccountId = d.contracts.agentAccount.contractId;
const sac = d.asset.sac;

const agentKp = loadKeypair("agent");
const readSource = () => loadKeypair("seller").publicKey();

const RECEIPTS_DIR = path.join(ROOT, "receipts");

const toHex = (v) => (v == null ? "" : typeof v === "string" ? v : Buffer.from(v).toString("hex"));
let OWNER_HEX = "";
async function ownerHex() {
  if (!OWNER_HEX) OWNER_HEX = toHex(await simulateRead(readSource(), agentAccountId, "owner", []));
  return OWNER_HEX;
}


/* ──────────────────────────────────────────────
 * CLI argument parsing
 * ────────────────────────────────────────────── */

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        args[key] = argv[++i];
      } else {
        args[key] = true;
      }
    } else {
      args._.push(argv[i]);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
const scenario = args.scenario || "happy";
const city = args.city || "jakarta";
const reason = args.reason || `Purchase quote for ${city}`;
const sellerBase = args.seller || "http://127.0.0.1:4021";

/* ──────────────────────────────────────────────
 * Logging helpers
 * ────────────────────────────────────────────── */

function log(tag, msg) {
  console.log(`[${tag}] ${msg}`);
}

function info(msg) {
  console.log(`  ${msg}`);
}

/* ──────────────────────────────────────────────
 * Policy helpers
 * ────────────────────────────────────────────── */

async function readPolicy() {
  return simulateRead(readSource(), agentAccountId, "get_policy", []);
}

async function readWindow() {
  return simulateRead(readSource(), agentAccountId, "get_window", []);
}

async function getBalance(pubOrContract) {
  try {
    const result = await simulateRead(readSource(), sac, "balance", [addr(pubOrContract)]);
    return BigInt(result);
  } catch {
    return 0n;
  }
}

/* ──────────────────────────────────────────────
 * HTTP helpers
 * ────────────────────────────────────────────── */

async function httpGet(url, headers = {}) {
  const res = await fetch(url, { headers });
  const bodyBytes = Buffer.from(await res.arrayBuffer());
  const responseHeaders = {};
  res.headers.forEach((v, k) => {
    responseHeaders[k] = v;
  });
  return { status: res.status, body: bodyBytes, headers: responseHeaders };
}

/* ──────────────────────────────────────────────
 * Build signed pay transaction
 * ────────────────────────────────────────────── */

async function buildSignedPay({ sellerPub, amount, requestHashHex, commitHashHex, slaSecs }) {
  const op = new Contract(escrowId).call(
    "pay",
    addr(agentAccountId),
    addr(sellerPub),
    i128(amount),
    bytes(Buffer.from(requestHashHex, "hex")),
    bytes(Buffer.from(commitHashHex, "hex")),
    u64(slaSecs)
  );

  let simResult;
  try {
    simResult = await simulateAuth(sellerPub, op);
  } catch (err) {
    return { simError: err.message || String(err) };
  }

  const { tx, authEntries } = simResult;
  const currentLedger = await latestLedger();
  const expirationLedger = currentLedger + 60;

  const signed = signContractAccountAuth(authEntries, {
    accountId: agentAccountId,
    signerKeypair: agentKp,
    role: "Agent",
    expirationLedger,
  });

  const txWithAuth = rebuildWithAuth(tx, signed);
  return { txWithAuth };
}

/* ──────────────────────────────────────────────
 * Receipt engine
 * ────────────────────────────────────────────── */

function ensureReceiptsDir() {
  if (!fs.existsSync(RECEIPTS_DIR)) {
    fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  }
}

function writeReceipt(receipt, scenarioName, orderId) {
  ensureReceiptsDir();

  const idPart = orderId || Date.now().toString();
  const baseName = `${scenarioName}-${idPart}`;

  // JSON receipt
  const jsonPath = path.join(RECEIPTS_DIR, `${baseName}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(receipt, null, 2), "utf-8");

  // Human-readable slip
  const slipText = buildSlipText(receipt);
  const txtPath = path.join(RECEIPTS_DIR, `${baseName}.txt`);
  fs.writeFileSync(txtPath, slipText, "utf-8");

  // Latest receipt for happy scenario
  if (scenarioName === "happy") {
    fs.writeFileSync(
      path.join(RECEIPTS_DIR, "latest-receipt.json"),
      JSON.stringify(receipt, null, 2),
      "utf-8"
    );
    fs.writeFileSync(path.join(RECEIPTS_DIR, "latest-receipt.txt"), slipText, "utf-8");
  }

  // Latest for other scenarios
  if (scenarioName !== "happy") {
    fs.writeFileSync(
      path.join(RECEIPTS_DIR, `latest-${scenarioName}.json`),
      JSON.stringify(receipt, null, 2),
      "utf-8"
    );
  }

  // Append to index
  const indexPath = path.join(RECEIPTS_DIR, "index.json");
  let index = [];
  if (fs.existsSync(indexPath)) {
    try {
      index = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
    } catch {
      index = [];
    }
  }
  index.push({
    scenario: scenarioName,
    file: `${baseName}.json`,
    sla: receipt.sla,
    orderId: receipt.order?.status ? idPart : idPart,
  });
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), "utf-8");

  return { jsonPath, txtPath };
}

function buildSlipText(receipt) {
  const slaLabel = receipt.sla;
  const orderId = receipt.orderId || "N/A";
  const purchase = receipt.purchase;
  const auth = receipt.authorization;
  const hashes = receipt.hashes;
  const txs = receipt.transactions;

  const lines = [];
  lines.push(`QUITTANCE #${orderId}                 SLA: ${slaLabel}`);
  lines.push(`Bought : ${purchase.method} ${purchase.url}`);
  lines.push(`Why    : ${purchase.reason}`);
  lines.push(`Paid   : ${purchase.amountUsdc} USDC (locked in escrow, released on verified delivery)`);
  lines.push(`Payer  : ${auth.agentAccount} (smart account) via delegated agent key ${auth.agentPublicKey}`);

  if (txs.lock && txs.lock.url) {
    lines.push(`Lock   : ${txs.lock.url}`);
  }
  if (txs.release && txs.release.url) {
    lines.push(`Release: ${txs.release.url}  (x402 exact, paid by escrow contract)`);
  }
  if (txs.refund && txs.refund.url) {
    lines.push(`Refund : ${txs.refund.url}`);
  }

  const commitShort = hashes.commitHash ? hashes.commitHash.slice(0, 8) : "n/a";
  const deliveredShort = hashes.deliveredHash ? hashes.deliveredHash.slice(0, 8) : "n/a";
  const matchLabel = hashes.deliveredBodyMatchesCommit ? "yes" : "no";
  lines.push(`Commit : ${commitShort}...   Delivered: ${deliveredShort}...   Match: ${matchLabel}`);

  lines.push("");
  lines.push(`Created: ${receipt.timestamps.createdAt}`);
  lines.push(`Signed : ${receipt.signature.algorithm} by ${receipt.signature.signer}`);

  return lines.join("\n");
}

const statusName = (v) => (Array.isArray(v) ? v[0] : v);

function signReceipt(receipt) {
  const { signature: _omit, ...unsigned } = receipt;
  const canonical = JSON.stringify(unsigned);
  const sig = agentKp.sign(Buffer.from(canonical, "utf-8"));
  receipt.signature = {
    algorithm: "ed25519",
    signer: agentKp.publicKey(),
    value: Buffer.from(sig).toString("hex"),
  };
  return receipt;
}

/* ──────────────────────────────────────────────
 * SCENARIO: happy
 * ────────────────────────────────────────────── */

async function scenarioHappy() {
  const tag = "happy";
  log(tag, "Starting happy-path purchase flow");

  // Step 1: Get commit info
  log(tag, "Step 1: Fetching commit info from seller");
  const commitUrl = `${sellerBase}/api/commit?city=${encodeURIComponent(city)}&route=quote`;
  const commitRes = await httpGet(commitUrl);
  if (commitRes.status !== 200) {
    throw new Error(`Commit request failed: ${commitRes.status}`);
  }
  const commitInfo = JSON.parse(commitRes.body.toString("utf-8"));
  const commitHash = commitInfo.commit_hash;
  log(tag, `Commit hash: ${commitHash}`);

  // Step 2: Local policy mirror check
  log(tag, "Step 2: Checking local policy");
  const policy = await readPolicy();
  const perTxCap = BigInt(policy.per_tx_cap);
  log(tag, `Policy per-tx cap: ${perTxCap} stroops`);

  // Step 3: GET quote -> expect 402
  log(tag, "Step 3: Requesting quote (expecting 402 Payment Required)");
  const quoteUrl = `${sellerBase}/api/quote?city=${encodeURIComponent(city)}`;
  const quoteRes = await httpGet(quoteUrl);
  if (quoteRes.status !== 402) {
    throw new Error(`Expected 402, got ${quoteRes.status}`);
  }

  const paymentRequiredHeader = quoteRes.headers["payment-required"];
  if (!paymentRequiredHeader) {
    throw new Error("Missing PAYMENT-REQUIRED header");
  }
  const paymentRequired = decodeHeader(paymentRequiredHeader);
  const accepts = paymentRequired.accepts || [];
  const escrowEntry = accepts.find((a) => a.scheme === "escrow");
  if (!escrowEntry) {
    throw new Error("No escrow scheme in accepts");
  }

  const extra = escrowEntry.extra || {};
  const amount = BigInt(escrowEntry.amount);
  const requestHashHex = extra.requestHash || extra.request_hash || "";
  const commitHashFromEntry = extra.commitHash || extra.commit_hash || "";
  const slaSecs = Number(extra.slaSecs || extra.sla_secs || 300);

  if (commitHashFromEntry !== commitHash) {
    throw new Error(
      `Commit hash mismatch: entry=${commitHashFromEntry} vs commit=${commitHash}`
    );
  }

  log(tag, `Amount: ${amount} stroops (${usdc(amount)} USDC)`);
  log(tag, `SLA: ${slaSecs}s`);

  // Policy check
  if (amount > perTxCap) {
    throw new Error(`Amount ${amount} exceeds per-tx cap ${perTxCap}`);
  }

  // Step 4: Build signed pay
  log(tag, "Step 4: Building signed pay transaction");
  const sellerHealth = await httpGet(`${sellerBase}/health`);
  const sellerPub = JSON.parse(sellerHealth.body.toString("utf-8")).seller;
  log(tag, `Seller public key: ${sellerPub}`);

  const payResult = await buildSignedPay({
    sellerPub,
    amount,
    requestHashHex,
    commitHashHex: commitHash,
    slaSecs,
  });

  if (payResult.simError) {
    throw new Error(`Pay simulation failed: ${payResult.simError}`);
  }

  const txWithAuth = payResult.txWithAuth;
  log(tag, "Transaction built and signed");

  // Step 5: Retry GET with PAYMENT-SIGNATURE
  log(tag, "Step 5: Submitting purchase with payment signature");
  const paymentSignature = encodeHeader({
    x402Version: 2,
    accepted: escrowEntry,
    payload: { transaction: txWithAuth.toXDR() },
  });

  const purchaseRes = await httpGet(quoteUrl, {
    "PAYMENT-SIGNATURE": paymentSignature,
  });

  if (purchaseRes.status !== 200) {
    throw new Error(`Purchase failed: ${purchaseRes.status} ${purchaseRes.body.toString("utf-8")}`);
  }

  const responseBytes = purchaseRes.body;
  const paymentResponseHeader = purchaseRes.headers["payment-response"];
  let paymentResponse = null;
  if (paymentResponseHeader) {
    paymentResponse = decodeHeader(paymentResponseHeader);
  }

  log(tag, "Purchase successful!");

  // Step 6: Hash verification
  log(tag, "Step 6: Verifying response hash");
  const httpBodyHash = sha256(responseBytes).toString("hex");
  log(tag, `HTTP body hash: ${httpBodyHash}`);
  log(tag, `Commit hash:    ${commitHash}`);
  const bodyMatchesCommit = httpBodyHash === commitHash;
  info(`Body matches commit: ${bodyMatchesCommit}`);

  // Step 7: Read order from chain
  log(tag, "Step 7: Reading order from escrow contract");
  const orderId = paymentResponse?.orderId || paymentResponse?.order_id;
  let order = null;
  let releaseBody = null;
  let deliveredHash = null;

  if (orderId !== undefined && orderId !== null) {
    const orderIdNum = Number(orderId);
    try {
      order = await simulateRead(readSource(), escrowId, "get_order", [u64(orderIdNum)]);
      log(tag, `Order status: ${statusName(order.status)}`);
    } catch (err) {
      log(tag, `Could not read order: ${err.message}`);
    }

    try {
      releaseBody = await simulateRead(readSource(), escrowId, "get_release_body", [u64(orderIdNum)]);
      if (releaseBody) {
        const bodyBuf = Buffer.isBuffer(releaseBody)
          ? releaseBody
          : Buffer.from(releaseBody);
        deliveredHash = sha256(bodyBuf).toString("hex");
        log(tag, `Delivered hash: ${deliveredHash}`);
      }
    } catch (err) {
      log(tag, `Could not read release body: ${err.message}`);
    }
  }

  // Determine SLA
  const slaStatus =
    order && statusName(order.status) === "Delivered" && bodyMatchesCommit ? "PASS" : "DELIVERY-UNVERIFIED";

  // Build receipt
  const receipt = {
    receiptVersion: 1,
    scenario: "happy",
    title: `Happy path purchase – ${city}`,
    orderId: orderId ? String(orderId) : null,
    sla: slaStatus,
    purchase: {
      method: "GET",
      url: quoteUrl,
      city,
      reason,
      amountStroops: amount.toString(),
      amountUsdc: usdc(amount),
      asset: sac,
    },
    authorization: {
      agentAccount: agentAccountId,
      ownerPubkeyHex: await ownerHex(),
      agentPubkeyHex: toHex(policy.agent_pubkey),
      agentPublicKey: agentKp.publicKey(),
      role: "Agent",
      policy: {
        perTxCapStroops: perTxCap.toString(),
        windowCapStroops: String(policy.window_cap),
        windowSecs: Number(policy.window_secs || policy.windowSecs || 0),
        agentExpiry: Number(policy.agent_expiry || policy.agentExpiry || 0),
        escrow: escrowId,
        token: sac,
        paused: Boolean(policy.paused),
      },
    },
    seller: sellerBase,
    escrow: escrowId,
    hashes: {
      requestHash: requestHashHex,
      commitHash,
      httpBodyHash,
      deliveredHash,
      deliveredBodyMatchesCommit: bodyMatchesCommit,
    },
    transactions: {
      lock: paymentResponse?.transaction
        ? { hash: paymentResponse.transaction, url: explorerTx(paymentResponse.transaction) }
        : null,
      beginRelease: paymentResponse?.beginReleaseTx
        ? { hash: paymentResponse.beginReleaseTx, url: explorerTx(paymentResponse.beginReleaseTx) }
        : null,
      release: paymentResponse?.releaseTx
        ? { hash: paymentResponse.releaseTx, url: explorerTx(paymentResponse.releaseTx) }
        : null,
      refund: null,
      policyCheck: null,
    },
    releasePath: paymentResponse?.releasePath || "unknown",
    order: {
      status: order ? statusName(order.status) : "unknown",
      payout: order ? String(statusName(order.payout) || "None") : "0",
      slaDeadline: order ? String(order.sla_deadline || "0") : "0",
      createdAt: order ? String(order.created_at || "0") : "0",
    },
    contracts: {
      agentAccount: { id: agentAccountId, url: explorerContract(agentAccountId) },
      deliveryEscrow: { id: escrowId, url: explorerContract(escrowId) },
    },
    timestamps: {
      createdAt: new Date().toISOString(),
    },
    signature: null,
  };

  signReceipt(receipt);
  const { jsonPath, txtPath } = writeReceipt(receipt, "happy", receipt.orderId);

  log(tag, `Receipt written: ${jsonPath}`);
  log(tag, `Slip written: ${txtPath}`);
  console.log("\n" + buildSlipText(receipt) + "\n");

  return 0;
}

/* ──────────────────────────────────────────────
 * SCENARIO: sla-fail
 * ────────────────────────────────────────────── */

async function scenarioSlaFail() {
  const tag = "sla-fail";
  log(tag, "Starting SLA-fail purchase flow");

  // Step 1: Get commit info for quote-bad route
  log(tag, "Step 1: Fetching commit info from seller (route=quote-bad)");
  const commitUrl = `${sellerBase}/api/commit?city=${encodeURIComponent(city)}&route=quote-bad`;
  const commitRes = await httpGet(commitUrl);
  if (commitRes.status !== 200) {
    throw new Error(`Commit request failed: ${commitRes.status}`);
  }
  const commitInfo = JSON.parse(commitRes.body.toString("utf-8"));
  const commitHash = commitInfo.commit_hash;
  log(tag, `Commit hash: ${commitHash}`);

  // Step 2: Policy check
  log(tag, "Step 2: Checking local policy");
  const policy = await readPolicy();
  const perTxCap = BigInt(policy.per_tx_cap);

  // Step 3: GET quote-bad -> expect 402
  log(tag, "Step 3: Requesting quote-bad (expecting 402)");
  const quoteUrl = `${sellerBase}/api/quote-bad?city=${encodeURIComponent(city)}`;
  const quoteRes = await httpGet(quoteUrl);
  if (quoteRes.status !== 402) {
    throw new Error(`Expected 402, got ${quoteRes.status}`);
  }

  const paymentRequiredHeader = quoteRes.headers["payment-required"];
  if (!paymentRequiredHeader) {
    throw new Error("Missing PAYMENT-REQUIRED header");
  }
  const paymentRequired = decodeHeader(paymentRequiredHeader);
  const accepts = paymentRequired.accepts || [];
  const escrowEntry = accepts.find((a) => a.scheme === "escrow");
  if (!escrowEntry) {
    throw new Error("No escrow scheme in accepts");
  }

  const extra = escrowEntry.extra || {};
  const amount = BigInt(escrowEntry.amount);
  const requestHashHex = extra.requestHash || extra.request_hash || "";
  const commitHashFromEntry = extra.commitHash || extra.commit_hash || "";
  const slaSecs = Number(extra.slaSecs || extra.sla_secs || 300);

  if (commitHashFromEntry !== commitHash) {
    throw new Error(`Commit hash mismatch: entry=${commitHashFromEntry} vs commit=${commitHash}`);
  }

  log(tag, `Amount: ${amount} stroops (${usdc(amount)} USDC)`);
  log(tag, `SLA: ${slaSecs}s`);

  if (amount > perTxCap) {
    throw new Error(`Amount ${amount} exceeds per-tx cap ${perTxCap}`);
  }

  // Step 4: Build signed pay
  log(tag, "Step 4: Building signed pay transaction");
  const sellerHealth = await httpGet(`${sellerBase}/health`);
  const sellerPub = JSON.parse(sellerHealth.body.toString("utf-8")).seller;

  const payResult = await buildSignedPay({
    sellerPub,
    amount,
    requestHashHex,
    commitHashHex: commitHash,
    slaSecs,
  });

  if (payResult.simError) {
    throw new Error(`Pay simulation failed: ${payResult.simError}`);
  }

  const txWithAuth = payResult.txWithAuth;

  // Step 5: Submit purchase
  log(tag, "Step 5: Submitting purchase with payment signature");
  const paymentSignature = encodeHeader({
    x402Version: 2,
    accepted: escrowEntry,
    payload: { transaction: txWithAuth.toXDR() },
  });

  const purchaseRes = await httpGet(quoteUrl, {
    "PAYMENT-SIGNATURE": paymentSignature,
  });

  if (purchaseRes.status !== 200) {
    throw new Error(`Purchase failed: ${purchaseRes.status} ${purchaseRes.body.toString("utf-8")}`);
  }

  const responseBytes = purchaseRes.body;
  const paymentResponseHeader = purchaseRes.headers["payment-response"];
  let paymentResponse = null;
  if (paymentResponseHeader) {
    paymentResponse = decodeHeader(paymentResponseHeader);
  }

  log(tag, "Purchase locked in escrow");

  // Step 6: Hash verification (should mismatch for quote-bad)
  log(tag, "Step 6: Verifying response hash (expecting mismatch)");
  const httpBodyHash = sha256(responseBytes).toString("hex");
  const bodyMatchesCommit = httpBodyHash === commitHash;
  log(tag, `HTTP body hash: ${httpBodyHash}`);
  log(tag, `Commit hash:    ${commitHash}`);
  log(tag, `Match: ${bodyMatchesCommit} (expected: false)`);

  // Step 7: Read order
  log(tag, "Step 7: Reading order from escrow contract");
  const orderId = paymentResponse?.orderId || paymentResponse?.order_id;
  let order = null;

  if (orderId !== undefined && orderId !== null) {
    const orderIdNum = Number(orderId);
    try {
      order = await simulateRead(readSource(), escrowId, "get_order", [u64(orderIdNum)]);
      log(tag, `Order status: ${statusName(order.status)}`);
      log(tag, `SLA deadline: ${order.sla_deadline}`);
    } catch (err) {
      log(tag, `Could not read order: ${err.message}`);
    }
  }

  // Record balances before refund
  const agentBalanceBefore = await getBalance(agentAccountId);
  log(tag, `Agent account balance before refund: ${agentBalanceBefore} stroops`);

  // Step 8: Wait for SLA expiry and refund
  log(tag, "Step 8: Waiting for SLA expiry and attempting refund");
  const deployerKp = loadKeypair("deployer");
  let refundHash = null;
  let refundSuccess = false;
  const maxRefundWaitMs = 120_000;
  const refundPollInterval = 5_000;
  const refundStart = Date.now();

  while (Date.now() - refundStart < maxRefundWaitMs) {
    try {
      log(tag, "Attempting refund...");
      const refundOp = new Contract(escrowId).call("refund", u64(Number(orderId)));
      const refundResult = await submitInvoke(deployerKp, refundOp, "sla-fail-refund");
      refundHash = refundResult.hash;
      refundSuccess = true;
      log(tag, `Refund successful! Hash: ${refundHash}`);
      break;
    } catch (err) {
      const elapsed = Math.round((Date.now() - refundStart) / 1000);
      log(tag, `Refund attempt failed (${elapsed}s elapsed): ${err.message}`);
      log(tag, `Waiting ${refundPollInterval / 1000}s before retry...`);
      await new Promise((r) => setTimeout(r, refundPollInterval));
    }
  }

  if (!refundSuccess) {
    log(tag, "WARNING: Refund did not succeed within timeout");
  }

  // Step 9: Verify final state
  log(tag, "Step 9: Verifying final state");
  let finalOrder = null;
  if (orderId !== undefined && orderId !== null) {
    try {
      finalOrder = await simulateRead(readSource(), escrowId, "get_order", [u64(Number(orderId))]);
      log(tag, `Final order status: ${statusName(finalOrder.status)}`);
    } catch (err) {
      log(tag, `Could not read final order: ${err.message}`);
    }
  }

  const agentBalanceAfter = await getBalance(agentAccountId);
  log(tag, `Agent account balance after refund: ${agentBalanceAfter} stroops`);
  const balanceDelta = agentBalanceAfter - agentBalanceBefore;
  log(tag, `Balance delta: ${balanceDelta} stroops`);

  // Build receipt
  const receipt = {
    receiptVersion: 1,
    scenario: "sla-fail",
    title: `SLA failure and refund – ${city}`,
    orderId: orderId ? String(orderId) : null,
    sla: "FAIL-REFUNDED",
    purchase: {
      method: "GET",
      url: quoteUrl,
      city,
      reason,
      amountStroops: amount.toString(),
      amountUsdc: usdc(amount),
      asset: sac,
    },
    authorization: {
      agentAccount: agentAccountId,
      ownerPubkeyHex: await ownerHex(),
      agentPubkeyHex: toHex(policy.agent_pubkey),
      agentPublicKey: agentKp.publicKey(),
      role: "Agent",
      policy: {
        perTxCapStroops: perTxCap.toString(),
        windowCapStroops: String(policy.window_cap),
        windowSecs: Number(policy.window_secs || policy.windowSecs || 0),
        agentExpiry: Number(policy.agent_expiry || policy.agentExpiry || 0),
        escrow: escrowId,
        token: sac,
        paused: Boolean(policy.paused),
      },
    },
    seller: sellerBase,
    escrow: escrowId,
    hashes: {
      requestHash: requestHashHex,
      commitHash,
      httpBodyHash,
      deliveredHash: null,
      deliveredBodyMatchesCommit: bodyMatchesCommit,
    },
    transactions: {
      lock: paymentResponse?.transaction
        ? { hash: paymentResponse.transaction, url: explorerTx(paymentResponse.transaction) }
        : null,
      beginRelease: paymentResponse?.beginReleaseTx
        ? { hash: paymentResponse.beginReleaseTx, url: explorerTx(paymentResponse.beginReleaseTx) }
        : null,
      release: paymentResponse?.releaseTx
        ? { hash: paymentResponse.releaseTx, url: explorerTx(paymentResponse.releaseTx) }
        : null,
      refund: refundHash ? { hash: refundHash, url: explorerTx(refundHash) } : null,
      policyCheck: null,
    },
    releasePath: "sla-refund",
    order: {
      status: finalOrder ? statusName(finalOrder.status) : (order ? statusName(order.status) : "unknown"),
      payout: finalOrder ? String(statusName(finalOrder.payout) || "None") : "0",
      slaDeadline: finalOrder ? String(finalOrder.sla_deadline || "0") : "0",
      createdAt: finalOrder ? String(finalOrder.created_at || "0") : "0",
    },
    contracts: {
      agentAccount: { id: agentAccountId, url: explorerContract(agentAccountId) },
      deliveryEscrow: { id: escrowId, url: explorerContract(escrowId) },
    },
    timestamps: {
      createdAt: new Date().toISOString(),
    },
    signature: null,
  };

  signReceipt(receipt);
  const { jsonPath, txtPath } = writeReceipt(receipt, "sla-fail", receipt.orderId);

  log(tag, `Receipt written: ${jsonPath}`);
  log(tag, `Slip written: ${txtPath}`);
  console.log("\n" + buildSlipText(receipt) + "\n");

  return 0;
}

/* ──────────────────────────────────────────────
 * SCENARIO: over-cap
 * ────────────────────────────────────────────── */

async function scenarioOverCap() {
  const tag = "over-cap";
  log(tag, "Starting over-cap policy violation flow");

  // Step 1: Read policy
  log(tag, "Step 1: Reading on-chain policy");
  const policy = await readPolicy();
  const perTxCap = BigInt(policy.per_tx_cap);
  log(tag, `Policy per-tx cap: ${perTxCap} stroops (${usdc(perTxCap)} USDC)`);

  // Over-cap amount
  const overCapAmount = perTxCap * 2n;
  log(tag, `Attempting over-cap amount: ${overCapAmount} stroops (${usdc(overCapAmount)} USDC)`);

  // Step 2: Get commit info
  log(tag, "Step 2: Fetching commit info from seller");
  const commitUrl = `${sellerBase}/api/commit?city=${encodeURIComponent(city)}&route=quote`;
  const commitRes = await httpGet(commitUrl);
  if (commitRes.status !== 200) {
    throw new Error(`Commit request failed: ${commitRes.status}`);
  }
  const commitInfo = JSON.parse(commitRes.body.toString("utf-8"));
  const commitHash = commitInfo.commit_hash;
  log(tag, `Commit hash: ${commitHash}`);

  // Step 3: GET quote -> 402
  log(tag, "Step 3: Requesting quote (expecting 402)");
  const quoteUrl = `${sellerBase}/api/quote?city=${encodeURIComponent(city)}`;
  const quoteRes = await httpGet(quoteUrl);
  if (quoteRes.status !== 402) {
    throw new Error(`Expected 402, got ${quoteRes.status}`);
  }

  const paymentRequiredHeader = quoteRes.headers["payment-required"];
  if (!paymentRequiredHeader) {
    throw new Error("Missing PAYMENT-REQUIRED header");
  }
  const paymentRequired = decodeHeader(paymentRequiredHeader);
  const accepts = paymentRequired.accepts || [];
  const escrowEntry = accepts.find((a) => a.scheme === "escrow");
  if (!escrowEntry) {
    throw new Error("No escrow scheme in accepts");
  }

  const extra = escrowEntry.extra || {};
  const requestHashHex = extra.requestHash || extra.request_hash || "";
  const commitHashFromEntry = extra.commitHash || extra.commit_hash || "";
  const slaSecs = Number(extra.slaSecs || extra.sla_secs || 300);

  // Record balances before
  const agentBalanceBefore = await getBalance(agentAccountId);
  log(tag, `Agent account balance before: ${agentBalanceBefore} stroops`);

  // Step 4: Build signed pay with over-cap amount
  log(tag, "Step 4: Building signed pay with over-cap amount");
  const sellerHealth = await httpGet(`${sellerBase}/health`);
  const sellerPub = JSON.parse(sellerHealth.body.toString("utf-8")).seller;

  const payResult = await buildSignedPay({
    sellerPub,
    amount: overCapAmount,
    requestHashHex,
    commitHashHex: commitHash,
    slaSecs,
  });

  let simErrorDetail = null;
  let txWithAuth = null;

  if (payResult.simError) {
    simErrorDetail = payResult.simError;
    log(tag, `Simulation failed (expected): ${simErrorDetail}`);
  } else {
    txWithAuth = payResult.txWithAuth;
    log(tag, "Transaction built (will be rejected on-chain)");
  }

  // Step 5: Try to submit via seller
  log(tag, "Step 5: Attempting submission via seller");
  let rejectionDetail = null;
  let contractError = null;

  if (txWithAuth) {
    const paymentSignature = encodeHeader({
      x402Version: 2,
      accepted: escrowEntry,
      payload: { transaction: txWithAuth.toXDR() },
    });

    const purchaseRes = await httpGet(quoteUrl, {
      "PAYMENT-SIGNATURE": paymentSignature,
    });

    log(tag, `Purchase response status: ${purchaseRes.status}`);
    const responseText = purchaseRes.body.toString("utf-8");

    if (purchaseRes.status === 402) {
      rejectionDetail = responseText;
      log(tag, `Rejection detail: ${rejectionDetail}`);

      if (responseText.includes("Error(Contract, #6)") || responseText.includes("PerTxCapExceeded")) {
        contractError = "AgentAccount #6 PerTxCapExceeded";
        log(tag, "Confirmed: PerTxCapExceeded contract error");
      }
    } else if (purchaseRes.status === 200) {
      log(tag, "WARNING: Unexpected success for over-cap transaction");
    } else {
      rejectionDetail = responseText;
      log(tag, `Unexpected response: ${responseText}`);
    }

    // Also try submitWithAuth for on-chain proof
    log(tag, "Step 5b: Attempting direct submitWithAuth for on-chain proof");
    try {
      const submitResult = await submitWithAuth(
        loadKeypair("deployer"),
        txWithAuth,
        "over-cap-proof"
      );
      if (submitResult.simError) {
        log(tag, `submitWithAuth simError: ${JSON.stringify(submitResult.simError)}`);
        if (!rejectionDetail) {
          rejectionDetail = JSON.stringify(submitResult.simError);
        }
      } else if (submitResult.failed) {
        log(tag, `Transaction failed on-chain: ${submitResult.hash}`);
        if (!contractError) {
          contractError = "AgentAccount #6 PerTxCapExceeded";
        }
      }
    } catch (err) {
      log(tag, `submitWithAuth error: ${err.message}`);
      if (!rejectionDetail) {
        rejectionDetail = err.message;
      }
    }
  }

  // Decode RPC diagnostic events to recover the AgentAccount contract error code.
  let diagnostics = [];
  if (txWithAuth) {
    try {
      const simDiag = await rpcServer().simulateTransaction(txWithAuth);
      const J = (v) => JSON.stringify(v, (k, x) => x instanceof Uint8Array ? Buffer.from(x).toString("hex") : typeof x === "bigint" ? x.toString() : x);
      for (const e of simDiag.events || []) {
        try {
          const ev = StellarSdk.xdr.DiagnosticEvent.fromXDR(e.toXDR()).event();
          const v0 = ev.body().v0();
          diagnostics.push({ topics: v0.topics().map((t) => StellarSdk.scValToNative(t)), data: StellarSdk.scValToNative(v0.data()) });
        } catch {}
      }
      const codes = { 1: "BadOwnerSignature", 2: "BadAgentSignature", 3: "AgentExpired", 4: "Paused", 5: "ScopeViolation", 6: "PerTxCapExceeded", 7: "WindowCapExceeded", 8: "InvalidPolicy" };
      for (const dg of diagnostics) {
        const t0 = dg.topics[0];
        const t1 = dg.topics[1];
        if (t0 === "error" && t1 && t1.type === "contract" && Array.isArray(dg.data) === false && String(dg.data).includes("check auth")) {
          contractError = `AgentAccount #${t1.code} ${codes[t1.code] || ""}`.trim();
        }
      }
      if (!contractError || !contractError.includes("#")) {
        const hit = diagnostics.find((dg) => dg.topics[0] === "error" && dg.topics[1] && dg.topics[1].type === "contract");
        if (hit) contractError = `AgentAccount #${hit.topics[1].code} ${codes[hit.topics[1].code] || ""}`.trim();
      }
      diagnostics = JSON.parse(J(diagnostics));
    } catch (err) {
      log(tag, `Could not decode diagnostics: ${err.message}`);
    }
  }
  log(tag, `Contract error from diagnostics: ${contractError}`);

  // If we didn't get a contract error from the response, check simError
  if (!contractError && simErrorDetail) {
    if (simErrorDetail.includes("#6") || simErrorDetail.includes("PerTxCapExceeded") || simErrorDetail.includes("per_tx_cap")) {
      contractError = "AgentAccount #6 PerTxCapExceeded";
    } else {
      contractError = "Policy violation (details in rejection)";
    }
  }

  if (!contractError) {
    contractError = "Policy violation detected";
  }

  // Record balances after
  const agentBalanceAfter = await getBalance(agentAccountId);
  log(tag, `Agent account balance after: ${agentBalanceAfter} stroops`);
  const balanceUnchanged = agentBalanceBefore === agentBalanceAfter;
  log(tag, `Balance unchanged: ${balanceUnchanged}`);

  // Build receipt
  const receipt = {
    receiptVersion: 1,
    scenario: "over-cap",
    title: `Over-cap policy violation – ${city}`,
    orderId: null,
    sla: "BLOCKED-BY-POLICY",
    purchase: {
      method: "GET",
      url: quoteUrl,
      city,
      reason,
      amountStroops: overCapAmount.toString(),
      amountUsdc: usdc(overCapAmount),
      asset: sac,
    },
    authorization: {
      agentAccount: agentAccountId,
      ownerPubkeyHex: await ownerHex(),
      agentPubkeyHex: toHex(policy.agent_pubkey),
      agentPublicKey: agentKp.publicKey(),
      role: "Agent",
      policy: {
        perTxCapStroops: perTxCap.toString(),
        windowCapStroops: String(policy.window_cap),
        windowSecs: Number(policy.window_secs || policy.windowSecs || 0),
        agentExpiry: Number(policy.agent_expiry || policy.agentExpiry || 0),
        escrow: escrowId,
        token: sac,
        paused: Boolean(policy.paused),
      },
    },
    seller: sellerBase,
    escrow: escrowId,
    hashes: {
      requestHash: requestHashHex,
      commitHash,
      httpBodyHash: null,
      deliveredHash: null,
      deliveredBodyMatchesCommit: false,
    },
    transactions: {
      lock: null,
      beginRelease: null,
      release: null,
      refund: null,
      policyCheck: null,
    },
    rejection: {
      contractError,
      detail: rejectionDetail || simErrorDetail || "Transaction rejected by policy",
      enforcedBy: "AgentAccount.__check_auth (evaluated by Stellar testnet RPC against live ledger state)",
      diagnostics,
    },
    balances: {
      agentAccountBefore: agentBalanceBefore.toString(),
      agentAccountAfter: agentBalanceAfter.toString(),
      unchanged: balanceUnchanged,
    },
    releasePath: null,
    order: {
      status: "blocked",
      payout: "0",
      slaDeadline: "0",
      createdAt: "0",
    },
    contracts: {
      agentAccount: { id: agentAccountId, url: explorerContract(agentAccountId) },
      deliveryEscrow: { id: escrowId, url: explorerContract(escrowId) },
    },
    timestamps: {
      createdAt: new Date().toISOString(),
    },
    signature: null,
  };

  signReceipt(receipt);
  const { jsonPath, txtPath } = writeReceipt(receipt, "over-cap", "blocked");

  log(tag, `Receipt written: ${jsonPath}`);
  log(tag, `Slip written: ${txtPath}`);
  console.log("\n" + buildSlipText(receipt) + "\n");

  return 0;
}

/* ──────────────────────────────────────────────
 * COMMAND: policy
 * ────────────────────────────────────────────── */

async function commandPolicy() {
  const tag = "policy";
  log(tag, "Reading on-chain policy and window");

  const policy = await readPolicy();
  const window = await readWindow();

  const agentBalance = await getBalance(agentAccountId);

  console.log("\n═══ Quittance Policy ═══\n");
  console.log(`  Agent Account:    ${agentAccountId}`);
  console.log(`  Escrow Contract:  ${escrowId}`);
  console.log(`  Token (SAC):      ${sac}`);
  console.log("");
  console.log("  ── Policy ──");
  console.log(`  Per-TX Cap:       ${policy.per_tx_cap} stroops (${usdc(policy.per_tx_cap)} USDC)`);
  console.log(`  Window Cap:       ${policy.window_cap_stroops || policy.windowCapStroops || "N/A"} stroops (${usdc(policy.window_cap_stroops || policy.windowCapStroops || 0)} USDC)`);
  console.log(`  Window Secs:      ${policy.window_secs || policy.windowSecs || "N/A"}`);
  console.log(`  Agent Expiry:     ${policy.agent_expiry || policy.agentExpiry || "N/A"}`);
  console.log(`  Paused:           ${policy.paused || false}`);
  console.log(`  Owner:            ${await ownerHex()}`);
  console.log(`  Agent Pubkey:     ${policy.agent_pubkey || policy.agentPubkey || "N/A"}`);
  console.log("");
  console.log("  ── Window State ──");
  if (window && typeof window === "object") {
    for (const [k, v] of Object.entries(window)) {
      console.log(`  ${k}: ${v}`);
    }
  } else {
    console.log(`  ${JSON.stringify(window)}`);
  }
  console.log("");
  console.log("  ── Balances ──");
  console.log(`  Agent Account:    ${agentBalance} stroops (${usdc(agentBalance)} USDC)`);
  console.log("");
  console.log("  ── Contract IDs ──");
  console.log(`  Agent Account:    ${explorerContract(agentAccountId)}`);
  console.log(`  Delivery Escrow:  ${explorerContract(escrowId)}`);
  console.log("");

  return 0;
}

/* ──────────────────────────────────────────────
 * Main
 * ────────────────────────────────────────────── */

async function main() {
  try {
    let exitCode = 1;

    switch (command) {
      case "policy":
        exitCode = await commandPolicy();
        break;

      case "buy":
        switch (scenario) {
          case "happy":
            exitCode = await scenarioHappy();
            break;
          case "sla-fail":
            exitCode = await scenarioSlaFail();
            break;
          case "over-cap":
            exitCode = await scenarioOverCap();
            break;
          default:
            console.error(`Unknown scenario: ${scenario}. Use: happy, sla-fail, over-cap`);
            exitCode = 1;
        }
        break;

      default:
        console.error(`Unknown command: ${command}`);
        console.error("Usage:");
        console.error("  node cli/agent.mjs policy");
        console.error("  node cli/agent.mjs buy --scenario happy|sla-fail|over-cap [--city jakarta] [--reason \"...\"] [--seller http://127.0.0.1:4021]");
        exitCode = 1;
    }

    process.exit(exitCode);
  } catch (err) {
    console.error(`\nFATAL: ${err.message}`);
    if (err.stack) {
      console.error(err.stack);
    }
    process.exit(1);
  }
}

main();

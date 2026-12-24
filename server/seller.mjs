/**
 * Quittance Seller Server – x402 escrow-protected market brief API.
 * Node 24 ESM, Express 5, @stellar/stellar-sdk 14.6.1
 */

import express from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  ROOT,
  NETWORK_PASSPHRASE,
  loadDeployments,
  rpcServer,
  loadKeypair,
  addr,
  i128,
  bytes,
  u64,
  simulateRead,
  submitInvoke,
  latestLedger,
  sha256,
  encodeHeader,
  decodeHeader,
  usdc,
  explorerTx,
} from "../src/lib/stellar.mjs";

const { rpc, Contract, TransactionBuilder, Operation, Networks, xdr } = StellarSdk;

/* ──────────────────────────────────────────────
 * Configuration
 * ────────────────────────────────────────────── */

const PORT = parseInt(process.env.PORT || "4021", 10);
const PRICE = parseInt(process.env.QUITTANCE_PRICE || "100000", 10);
const SLA_SECS = parseInt(process.env.QUITTANCE_SLA_SECS || "60", 10);

const d = loadDeployments();
const SAC = d.asset.sac;
const ESCROW_ID = d.contracts.deliveryEscrow.contractId;
const AGENT_ACCOUNT_ID = d.contracts.agentAccount.contractId;
const FACILITATOR_URL = d.facilitatorUrl;

const sellerKeypair = loadKeypair("seller");
const sellerPub = sellerKeypair.publicKey();

/* ──────────────────────────────────────────────
 * Deterministic dataset
 * ────────────────────────────────────────────── */

const DATASET = {
  jakarta: {
    city: "jakarta",
    asset: "XLM/USDC",
    risk: "medium",
    summary:
      "Jakarta markets show moderate volatility driven by regulatory uncertainty around digital asset taxation. Trading volumes remain elevated as retail participation grows.",
    sources: ["Bappebti Monthly Report", "IDX Trading Data", "Coindesk Asia"],
  },
  singapore: {
    city: "singapore",
    asset: "XLM/USDC",
    risk: "low",
    summary:
      "Singapore maintains a stable regulatory environment for digital assets. MAS guidelines provide clear frameworks, resulting in lower volatility and institutional confidence.",
    sources: ["MAS Bulletins", "Bloomberg SG", "CoinGecko API"],
  },
  tokyo: {
    city: "tokyo",
    asset: "XLM/USDC",
    risk: "low",
    summary:
      "Tokyo crypto markets benefit from Japan's progressive FSA regulation. High institutional adoption and clear licensing requirements contribute to market stability.",
    sources: ["FSA Japan Reports", "Tokyo Pro Exchange", "Nikkei Crypto"],
  },
  lisbon: {
    city: "lisbon",
    asset: "XLM/USDC",
    risk: "high",
    summary:
      "Lisbon's emerging crypto scene faces EU MiCA compliance headwinds. Regulatory ambiguity creates elevated risk for traders despite attractive southern European market access.",
    sources: ["CMVM Portugal", "EU MiCA Tracker", "Decentralised EU"],
  },
};

/**
 * Build the canonical response body for a given city.
 * @param {string} city
 * @returns {Buffer}
 */
function buildBody(city) {
  const entry = DATASET[city] || DATASET.jakarta;
  const obj = {
    product: "quittance-market-brief",
    city: entry.city,
    data: entry,
    disclaimer: "testnet demo data",
  };
  return Buffer.from(JSON.stringify(obj));
}

/* ──────────────────────────────────────────────
 * Helpers
 * ────────────────────────────────────────────── */

/**
 * JSON-safe serialization: BigInt → string, Uint8Array → hex.
 */
function safeReplacer(_key, value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  return value;
}

function safeJson(obj) {
  return JSON.parse(JSON.stringify(obj, safeReplacer));
}

/**
 * Compute the request hash for a given path and city.
 */
function computeRequestHash(path, city) {
  return sha256(Buffer.from(`GET ${path}?city=${city}`)).toString("hex");
}

/**
 * Compute the commit hash from the canonical body.
 */
function computeCommitHash(city) {
  return sha256(buildBody(city)).toString("hex");
}

/**
 * Poll RPC for a transaction hash until terminal status.
 */
async function pollTx(server, txHash, maxAttempts = 30, delayMs = 2000) {
  for (let i = 0; i < maxAttempts; i++) {
    const result = await server.getTransaction(txHash);
    if (result.status === "SUCCESS") return result;
    if (result.status === "FAILED") return result;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`pollTx timed out for ${txHash}`);
}

/**
 * Build the stock x402 "exact" accepts entry.
 */
function stockExactEntry() {
  return {
    scheme: "exact",
    network: "stellar:testnet",
    amount: String(PRICE),
    asset: SAC,
    payTo: sellerPub,
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  };
}

/**
 * Build the escrow accepts entry.
 */
function escrowEntry(commitHash, requestHash) {
  return {
    scheme: "escrow",
    network: "stellar:testnet",
    amount: String(PRICE),
    asset: SAC,
    payTo: ESCROW_ID,
    maxTimeoutSeconds: 60,
    extra: {
      escrow: ESCROW_ID,
      seller: sellerPub,
      agentAccount: AGENT_ACCOUNT_ID,
      commitHash,
      requestHash,
      slaSecs: SLA_SECS,
      extension: "quittance-escrow-v1",
    },
  };
}

/**
 * Build the settle requirements (stock exact for the settlement route).
 */
function settleRequirements() {
  return {
    scheme: "exact",
    network: "stellar:testnet",
    amount: String(PRICE),
    asset: SAC,
    payTo: sellerPub,
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  };
}

/* ──────────────────────────────────────────────
 * Express App
 * ────────────────────────────────────────────── */

const app = express();

// Static files
app.use("/", express.static(`${ROOT}/web`));
app.use("/receipts", express.static(`${ROOT}/receipts`));
app.use("/deployments", express.static(`${ROOT}/deployments`));

/* ── Route 1: GET /health ── */
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    seller: sellerPub,
    escrow: ESCROW_ID,
    agentAccount: AGENT_ACCOUNT_ID,
  });
});

/* ── Route 2: GET /api/commit ── */
app.get("/api/commit", (req, res) => {
  try {
    const city = (req.query.city || "jakarta").toLowerCase();
    const route = req.query.route || "quote";
    const routePath = route === "quote-bad" ? "/api/quote-bad" : "/api/quote";

    const requestHash = computeRequestHash(routePath, city);
    const commitHash = computeCommitHash(city);

    res.json({
      request_hash: requestHash,
      commit_hash: commitHash,
      sla_secs: SLA_SECS,
      seller: sellerPub,
      escrow: ESCROW_ID,
      agentAccount: AGENT_ACCOUNT_ID,
      asset: SAC,
      amount: String(PRICE),
      city,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Route 3: GET /api/quote and GET /api/quote-bad ── */

async function handlePaidRoute(req, res, isBad) {
  const city = (req.query.city || "jakarta").toLowerCase();
  const routePath = isBad ? "/api/quote-bad" : "/api/quote";
  const requestHash = computeRequestHash(routePath, city);
  const commitHash = computeCommitHash(city);

  const paymentSig = req.headers["payment-signature"];

  // No payment → 402
  if (!paymentSig) {
    const fullUrl = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
    const paymentRequired = encodeHeader({
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: {
        url: fullUrl,
        description: "Quittance market brief",
        mimeType: "application/json",
      },
      accepts: [stockExactEntry(), escrowEntry(commitHash, requestHash)],
    });

    res.set("PAYMENT-REQUIRED", paymentRequired);
    return res.status(402).json({ error: "payment required" });
  }

  // Decode payment payload
  let paymentPayload;
  try {
    paymentPayload = decodeHeader(paymentSig);
  } catch (e) {
    return res.status(402).json({ error: "invalid PAYMENT-SIGNATURE encoding" });
  }

  const txXdr = paymentPayload?.payload?.transaction;
  if (!txXdr) {
    return res.status(402).json({ error: "missing payload.transaction in payment payload" });
  }

  // Parse and validate the Soroban transaction
  let tx;
  try {
    tx = new StellarSdk.Transaction(txXdr, NETWORK_PASSPHRASE);
  } catch (e) {
    return res.status(402).json({ error: "invalid transaction XDR", detail: e.message });
  }

  // Validate the invocation
  const op = tx.operations[0];
  if (!op || op.type !== "invokeHostFunction") {
    return res.status(402).json({ error: "expected invokeHostFunction operation" });
  }

  const hf = op.func;
  // Extract contract ID and function name from the host function
  let contractId, funcName, funcArgs;
  try {
    // Parsed Operation: { type: "invokeHostFunction", func: xdr.HostFunction }
    const hostFn = hf && hf.switch ? hf : op.func;
    const invoker = hostFn.switch().name;
    if (invoker !== "hostFunctionTypeInvokeContract") {
      return res.status(402).json({ error: `unexpected host function type: ${invoker}` });
    }
    const inv = hostFn.invokeContract();
    contractId = StellarSdk.Address.fromScAddress(inv.contractAddress()).toString();
    funcName = inv.functionName().toString();
    funcArgs = inv.args();
  } catch (e) {
    return res.status(402).json({ error: "failed to parse invocation", detail: e.message });
  }

  if (contractId !== ESCROW_ID) {
    return res.status(402).json({ error: "contract mismatch", expected: ESCROW_ID, got: contractId });
  }
  if (funcName !== "pay") {
    return res.status(402).json({ error: "function mismatch", expected: "pay", got: funcName });
  }

  // Validate args: payer, seller, amount, request_hash, commit_hash, sla_secs
  try {
    const args = funcArgs.map((a) => StellarSdk.scValToNative(a));
    const [payer, paySeller, amount, reqHash, cmtHash, slaSecs] = args;

    const payerStr = typeof payer === "string" ? payer : payer.toString();
    const sellerStr = typeof paySeller === "string" ? paySeller : paySeller.toString();

    if (payerStr !== AGENT_ACCOUNT_ID) {
      return res.status(402).json({ error: "payer mismatch", expected: AGENT_ACCOUNT_ID, got: payerStr });
    }
    if (sellerStr !== sellerPub) {
      return res.status(402).json({ error: "seller mismatch", expected: sellerPub, got: sellerStr });
    }
    // Amount is NOT rejected here: an over-cap attempt must reach the chain so that
    // AgentAccount.__check_auth enforces the owner's per-tx cap on-chain.
    const hex = (v) => (typeof v === "string" ? v : Buffer.from(v).toString("hex"));
    if (hex(reqHash) !== requestHash) {
      return res.status(402).json({ error: "request_hash mismatch", expected: requestHash, got: reqHash });
    }
    if (hex(cmtHash) !== commitHash) {
      return res.status(402).json({ error: "commit_hash mismatch", expected: commitHash, got: cmtHash });
    }
    if (Number(slaSecs) !== SLA_SECS) {
      return res.status(402).json({ error: "sla_secs mismatch", expected: SLA_SECS, got: String(slaSecs) });
    }
  } catch (e) {
    return res.status(402).json({ error: "failed to validate args", detail: e.message });
  }

  // Simulate the transaction
  const server = rpcServer();
  let sim;
  try {
    sim = await server.simulateTransaction(tx);
  } catch (e) {
    return res.status(402).json({ error: "simulation request failed", detail: e.message });
  }

  if (rpc.Api.isSimulationError(sim)) {
    const fullUrl = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
    const paymentRequired = encodeHeader({
      x402Version: 2,
      error: "payment rejected",
      resource: {
        url: fullUrl,
        description: "Quittance market brief",
        mimeType: "application/json",
      },
      accepts: [stockExactEntry(), escrowEntry(commitHash, requestHash)],
    });
    res.set("PAYMENT-REQUIRED", paymentRequired);
    return res.status(402).json({ error: "payment rejected", detail: sim.error });
  }

  // Assemble, sign, submit
  let assembledTx;
  try {
    assembledTx = rpc.assembleTransaction(tx, sim).build();
    assembledTx.sign(sellerKeypair);
  } catch (e) {
    return res.status(402).json({ error: "assembly/sign failed", detail: e.message });
  }

  let sendResult;
  try {
    sendResult = await server.sendTransaction(assembledTx);
  } catch (e) {
    return res.status(402).json({ error: "send failed", detail: e.message });
  }

  const lockTxHash = sendResult.hash;

  // Poll
  let finalResult;
  try {
    finalResult = await pollTx(server, lockTxHash);
  } catch (e) {
    return res.status(500).json({ error: "poll failed", detail: e.message });
  }

  if (finalResult.status === "FAILED") {
    return res.status(402).json({
      error: "payment transaction failed",
      detail: finalResult,
    });
  }

  // Extract orderId from return value
  let orderId;
  try {
    orderId = StellarSdk.scValToNative(finalResult.returnValue);
  } catch (e) {
    return res.status(500).json({ error: "failed to parse orderId", detail: e.message });
  }

  /* ── Bad route: misbehaving seller ── */
  if (isBad) {
    const badBody = Buffer.from(
      JSON.stringify({
        product: "quittance-market-brief",
        city,
        data: null,
        error: "corrupted upstream response",
      })
    );

    const paymentResponse = encodeHeader({
      success: true,
      transaction: lockTxHash,
      payer: AGENT_ACCOUNT_ID,
      orderId: String(orderId),
      releaseTx: null,
      releasePath: "none",
      note: "seller failed to deliver the committed response",
    });

    res.set("PAYMENT-RESPONSE", paymentResponse);
    res.set("Content-Type", "application/json");
    return res.status(200).send(badBody);
  }

  /* ── Honest route: release via x402 facilitated path ── */
  const bodyBytes = buildBody(city);
  let beginReleaseTx = null;
  let releaseTx = null;
  let releasePath = "x402_facilitated";

  try {
    // Step a: begin_release
    const escrowContract = new Contract(ESCROW_ID);
    const beginOp = escrowContract.call(
      "begin_release",
      u64(orderId),
      bytes(bodyBytes)
    );
    const beginResult = await submitInvoke(sellerKeypair, beginOp, "begin_release");
    beginReleaseTx = beginResult.hash;

    // Step b: Build stock x402 exact payment where payer is the escrow contract
    // USDC SAC transfer from escrow to seller
    const sacContract = new Contract(SAC);
    const transferOp = sacContract.call(
      "transfer",
      addr(ESCROW_ID),
      addr(sellerPub),
      i128(PRICE)
    );

    // Build tx with seller as source account
    const account = await server.getAccount(sellerPub);
    const releaseTxBuilder = new TransactionBuilder(account, {
      fee: "100000",
      networkPassphrase: NETWORK_PASSPHRASE,
    }).addOperation(transferOp).setTimeout(60).build();

    // Simulate to get auth entries
    const releaseSim = await server.simulateTransaction(releaseTxBuilder);
    if (rpc.Api.isSimulationError(releaseSim)) {
      throw new Error(`release simulation failed: ${JSON.stringify(releaseSim.error)}`);
    }

    const releaseAuthEntries = (releaseSim.result && releaseSim.result.auth) || [];

    // Set expiration ledger and signature for escrow auth
    const currentLedger = await latestLedger();
    const expirationLedger = currentLedger + 10;

    const updatedAuthEntries = releaseAuthEntries.map((entry) => {
      const clone = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
      const creds = clone.credentials();
      const credsBody = creds.switch().name;

      let addressString;
      if (credsBody === "sorobanCredentialsAddress" || credsBody === "sorobanCredentialsAddressV2") {
        const credsObj = credsBody === "sorobanCredentialsAddress" ? creds.address() : creds.addressV2();
        addressString = StellarSdk.Address.fromScAddress(credsObj.address()).toString();
      } else {
        return clone;
      }

      if (addressString !== ESCROW_ID) {
        return clone;
      }

      const credentials = credsBody === "sorobanCredentialsAddress" ? creds.address() : creds.addressV2();
      credentials.signatureExpirationLedger(expirationLedger);

      // Set signature to scvBool(true) as non-void marker
      credentials.signature(xdr.ScVal.scvBool(true));

      return clone;
    });

    // Rebuild tx with auth entries
    const envelope = releaseTxBuilder.toEnvelope();
    const clonedEnvelope = xdr.TransactionEnvelope.fromXDR(envelope.toXDR("base64"), "base64");
    const v1 = clonedEnvelope.v1();
    const ops = v1.tx().operations();

    if (ops.length > 0) {
      const opBody = ops[0].body();
      const invokeOp = opBody.invokeHostFunctionOp();
      if (invokeOp) {
        invokeOp.auth(updatedAuthEntries);
      }
    }

    const releaseBuiltTx = new StellarSdk.Transaction(clonedEnvelope, NETWORK_PASSPHRASE);

    // Simulate again
    const releaseSim2 = await server.simulateTransaction(releaseBuiltTx);
    if (rpc.Api.isSimulationError(releaseSim2)) {
      throw new Error(`release simulation 2 failed: ${JSON.stringify(releaseSim2.error)}`);
    }

    // Assemble
    const releaseAssembled = rpc.assembleTransaction(releaseBuiltTx, releaseSim2).build();
    const releaseXdr = releaseAssembled.toXDR();

    // Step c: Build x402 PaymentPayload for settlement
    const settleUrl = `http://127.0.0.1:${PORT}/api/settle/${orderId}`;
    const paymentPayload = {
      x402Version: 2,
      resource: {
        url: settleUrl,
        description: "Quittance escrow release settlement",
        mimeType: "application/json",
      },
      accepted: settleRequirements(),
      payload: { transaction: releaseXdr },
    };

    // Step d: Pay the seller's own stock x402 route
    try {
      const settleRes = await fetch(settleUrl, {
        method: "GET",
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader(paymentPayload),
        },
      });

      if (settleRes.ok) {
        const paymentResponseHeader = settleRes.headers.get("PAYMENT-RESPONSE");
        if (paymentResponseHeader) {
          const settleResponse = decodeHeader(paymentResponseHeader);
          releaseTx = settleResponse.transaction || null;
        }
        if (!releaseTx) {
          const settleBody = await settleRes.json();
          releaseTx = settleBody.transaction || null;
        }
      } else {
        const txt = await settleRes.text();
        throw new Error(`settlement route returned ${settleRes.status}: ${txt}`);
      }
    } catch (settleErr) {
      console.error("[release] x402 facilitated settlement failed:", settleErr.message);
      // Step e: Fallback to direct transfer
      releasePath = "direct_transfer";
      const directOp = escrowContract.call(
        "deliver_direct",
        u64(orderId),
        bytes(bodyBytes)
      );
      const directResult = await submitInvoke(sellerKeypair, directOp, "deliver_direct");
      releaseTx = directResult.hash;
    }
  } catch (releaseErr) {
    // Fallback to direct transfer on any error
    console.error("[release] release error:", releaseErr.message);
    try {
      releasePath = "direct_transfer";
      const escrowContract = new Contract(ESCROW_ID);
      const directOp = escrowContract.call(
        "deliver_direct",
        u64(orderId),
        bytes(bodyBytes)
      );
      const directResult = await submitInvoke(sellerKeypair, directOp, "deliver_direct_fallback");
      releaseTx = directResult.hash;
    } catch (fallbackErr) {
      console.error("[release] deliver_direct fallback failed:", fallbackErr.message);
      // If even fallback fails, continue without release
      releaseTx = null;
    }
  }

  // Read order state
  let order = null;
  try {
    order = await simulateRead(sellerPub, ESCROW_ID, "get_order", [u64(orderId)]);
  } catch (e) {
    // Non-fatal
  }

  const paymentResponse = encodeHeader({
    success: true,
    network: "stellar:testnet",
    transaction: lockTxHash,
    payer: AGENT_ACCOUNT_ID,
    orderId: String(orderId),
    beginReleaseTx,
    releaseTx,
    releasePath,
    status: order ? order.status : null,
    payout: order ? order.payout : null,
  });

  res.set("PAYMENT-RESPONSE", paymentResponse);
  res.set("Content-Type", "application/json");
  return res.status(200).send(bodyBytes);
}

app.get("/api/quote", async (req, res) => {
  try {
    await handlePaidRoute(req, res, false);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/quote-bad", async (req, res) => {
  try {
    await handlePaidRoute(req, res, true);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Route 4: GET /api/settle/:orderId ── */
app.get("/api/settle/:orderId", async (req, res) => {
  try {
    const orderId = req.params.orderId;
    const paymentSig = req.headers["payment-signature"];

    if (!paymentSig) {
      const fullUrl = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
      const paymentRequired = encodeHeader({
        x402Version: 2,
        error: "PAYMENT-SIGNATURE header is required",
        resource: {
          url: fullUrl,
          description: "Quittance escrow release settlement",
          mimeType: "application/json",
        },
        accepts: [settleRequirements()],
      });
      res.set("PAYMENT-REQUIRED", paymentRequired);
      return res.status(402).json({ error: "payment required" });
    }

    // Decode payment payload
    let paymentPayload;
    try {
      paymentPayload = decodeHeader(paymentSig);
    } catch (e) {
      return res.status(402).json({ error: "invalid PAYMENT-SIGNATURE encoding" });
    }

    // Check on-chain: order must exist and have an open release
    let order;
    try {
      order = await simulateRead(sellerPub, ESCROW_ID, "get_order", [u64(orderId)]);
    } catch (e) {
      return res.status(402).json({ error: "order not found on-chain", detail: e.message });
    }

    if (!order) {
      return res.status(402).json({ error: "order not found" });
    }

    // Check releasing info
    let releasing;
    try {
      releasing = await simulateRead(sellerPub, ESCROW_ID, "get_releasing", []);
    } catch (e) {
      return res.status(402).json({ error: "no open release for this order", detail: e.message });
    }

    if (!releasing) {
      return res.status(402).json({ error: "no open release for this order" });
    }

    // Verify order_id matches
    const releasingOrderId = releasing.order_id !== undefined ? String(releasing.order_id) : null;
    if (releasingOrderId && releasingOrderId !== String(orderId)) {
      return res.status(402).json({ error: "release order_id mismatch" });
    }

    // POST to facilitator /verify
    const verifyBody = {
      x402Version: 2,
      paymentPayload,
      paymentRequirements: settleRequirements(),
    };

    let verifyRes;
    try {
      verifyRes = await fetch(`${FACILITATOR_URL}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(verifyBody),
      });
    } catch (e) {
      return res.status(502).json({ error: "facilitator verify request failed", detail: e.message });
    }

    const verifyData = await verifyRes.json();
    if (!verifyData.isValid) {
      return res.status(402).json({
        error: "payment verification failed",
        invalidReason: verifyData.invalidReason || verifyData.error,
      });
    }

    // POST to facilitator /settle
    let settleRes;
    try {
      settleRes = await fetch(`${FACILITATOR_URL}/settle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(verifyBody),
      });
    } catch (e) {
      return res.status(502).json({ error: "facilitator settle request failed", detail: e.message });
    }

    const settleData = await settleRes.json();
    if (!settleData.success) {
      return res.status(502).json({
        error: "settlement failed",
        errorReason: settleData.errorReason || settleData.error,
      });
    }

    const settleResponse = encodeHeader(settleData);
    res.set("PAYMENT-RESPONSE", settleResponse);

    return res.status(200).json({
      settled: true,
      transaction: settleData.transaction,
      orderId: String(orderId),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* ── Route 5: GET /api/order/:id ── */
app.get("/api/order/:id", async (req, res) => {
  try {
    const orderId = req.params.id;

    const order = await simulateRead(sellerPub, ESCROW_ID, "get_order", [u64(orderId)]);

    // Try to get release body
    let releaseBody = null;
    try {
      releaseBody = await simulateRead(sellerPub, ESCROW_ID, "get_release_body", [u64(orderId)]);
    } catch (e) {
      // Not available
    }

    const result = safeJson(order);
    if (releaseBody) {
      result.release_body = Buffer.from(releaseBody).toString("hex");
    }

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ──────────────────────────────────────────────
 * Start server
 * ────────────────────────────────────────────── */

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Quittance seller listening on http://127.0.0.1:${PORT}`);
});

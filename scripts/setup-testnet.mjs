#!/usr/bin/env node
/**
 * setup-testnet.mjs — prepare a self-contained Stellar Testnet deployment for the demo.
 *
 * Creates fresh testnet keys (deployer, seller, owner, agent) in .keys/ (gitignored),
 * funds them with Friendbot, opens USDC trustlines, buys testnet USDC with a path payment,
 * deploys DeliveryEscrow + AgentAccount from the committed WASM, registers the seller,
 * funds the AgentAccount, and writes deployments/runtime.json (public data only).
 *
 * If deployments/runtime.json already exists and --fresh is not passed, it only tops up
 * the AgentAccount balance when it drops below 0.2 USDC.
 *
 * Never prints secret keys.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";
import { rpc } from "@stellar/stellar-sdk";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PASS = StellarSdk.Networks.TESTNET;
const RPC = "https://soroban-testnet.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const USDC = new StellarSdk.Asset("USDC", USDC_ISSUER);
const KEYS = path.join(ROOT, ".keys");
const RUNTIME = path.join(ROOT, "deployments", "runtime.json");
const fresh = process.argv.includes("--fresh");

const server = new rpc.Server(RPC);
const horizon = new StellarSdk.Horizon.Server(HORIZON);

const log = (...a) => console.log("[setup]", ...a);

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok) {
    const t = await r.text();
    if (!/exist|funded/i.test(t)) throw new Error(`friendbot failed: ${r.status}`);
  }
}

function loadOrCreate(role) {
  fs.mkdirSync(KEYS, { recursive: true, mode: 0o700 });
  const f = path.join(KEYS, `${role}.secret`);
  if (fs.existsSync(f) && !fresh) return StellarSdk.Keypair.fromSecret(fs.readFileSync(f, "utf8").trim());
  const kp = StellarSdk.Keypair.random();
  fs.writeFileSync(f, kp.secret() + "\n", { mode: 0o600 });
  return kp;
}

async function submitClassic(kp, op) {
  const acct = await horizon.loadAccount(kp.publicKey());
  const tx = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS })
    .addOperation(op).setTimeout(60).build();
  tx.sign(kp);
  return (await horizon.submitTransaction(tx)).hash;
}

async function submitSoroban(kp, op, label) {
  const acct = await server.getAccount(kp.publicKey());
  const tx = new StellarSdk.TransactionBuilder(acct, { fee: "1000000", networkPassphrase: PASS })
    .addOperation(op).setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING") throw new Error(`${label}: send status ${sent.status}`);
  for (let i = 0; i < 60; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return { hash: sent.hash, value: r.returnValue ? StellarSdk.scValToNative(r.returnValue) : null };
    if (r.status === "FAILED") throw new Error(`${label}: tx failed ${sent.hash}`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`${label}: timeout ${sent.hash}`);
}

async function uploadWasm(kp, file) {
  const wasm = fs.readFileSync(file);
  const r = await submitSoroban(kp, StellarSdk.Operation.uploadContractWasm({ wasm }), "upload " + path.basename(file));
  return { hash: r.hash, wasmHash: crypto.createHash("sha256").update(wasm).digest() };
}

async function deploy(kp, wasmHash, constructorArgs, label) {
  const op = StellarSdk.Operation.createCustomContract({
    address: StellarSdk.Address.fromString(kp.publicKey()),
    wasmHash,
    constructorArgs,
  });
  const r = await submitSoroban(kp, op, label);
  const id = typeof r.value === "string" ? r.value : StellarSdk.Address.fromScVal(r.value).toString();
  return { hash: r.hash, id };
}

async function usdcBalance(id) {
  const acct = await server.getAccount(id.startsWith("G") ? id : (await deployerPub()));
  const tx = new StellarSdk.TransactionBuilder(acct, { fee: "100", networkPassphrase: PASS })
    .addOperation(new StellarSdk.Contract(USDC_SAC).call("balance", StellarSdk.Address.fromString(id).toScVal()))
    .setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) return 0n;
  return BigInt(StellarSdk.scValToNative(sim.result.retval));
}
let _dep = null;
async function deployerPub() { return _dep; }

async function ensureTrustline(kp) {
  const acct = await horizon.loadAccount(kp.publicKey());
  if (acct.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER)) return null;
  return submitClassic(kp, StellarSdk.Operation.changeTrust({ asset: USDC }));
}

async function main() {
  const runtimeExists = fs.existsSync(RUNTIME);
  if (runtimeExists && !fresh) {
    const rt = JSON.parse(fs.readFileSync(RUNTIME, "utf8"));
    _dep = rt.accounts.deployer;
    const bal = await usdcBalance(rt.contracts.agentAccount.contractId);
    log(`existing runtime deployment found; AgentAccount USDC balance = ${bal} stroops`);
    if (bal < 2_000_000n) {
      const dep = StellarSdk.Keypair.fromSecret(fs.readFileSync(path.join(KEYS, "deployer.secret"), "utf8").trim());
      const r = await submitSoroban(dep, new StellarSdk.Contract(USDC_SAC).call(
        "transfer",
        StellarSdk.Address.fromString(dep.publicKey()).toScVal(),
        StellarSdk.Address.fromString(rt.contracts.agentAccount.contractId).toScVal(),
        StellarSdk.nativeToScVal(5_000_000n, { type: "i128" }),
      ), "top up AgentAccount");
      log(`topped up AgentAccount with 0.5 USDC tx=${r.hash}`);
    }
    return;
  }

  const deployer = loadOrCreate("deployer");
  const seller = loadOrCreate("seller");
  const owner = loadOrCreate("owner");
  const agent = loadOrCreate("agent");
  _dep = deployer.publicKey();
  log(`deployer ${deployer.publicKey()}`);
  log(`seller   ${seller.publicKey()}`);
  log(`owner    ${owner.publicKey()} (owner key is never given to the agent)`);
  log(`agent    ${agent.publicKey()} (delegated key held by the agent process)`);

  for (const kp of [deployer, seller]) await friendbot(kp.publicKey());
  log("funded deployer and seller via Friendbot");

  await ensureTrustline(deployer);
  await ensureTrustline(seller);
  const buyTx = await submitClassic(deployer, StellarSdk.Operation.pathPaymentStrictReceive({
    sendAsset: StellarSdk.Asset.native(), sendMax: "500", destination: deployer.publicKey(),
    destAsset: USDC, destAmount: "5", path: [],
  }));
  log(`bought 5 testnet USDC via XLM path payment tx=${buyTx}`);

  const wasmDir = path.join(ROOT, "contracts", "wasm");
  const esc = await uploadWasm(deployer, path.join(wasmDir, "delivery_escrow.wasm"));
  const escrow = await deploy(deployer, esc.wasmHash, [StellarSdk.Address.fromString(USDC_SAC).toScVal()], "deploy DeliveryEscrow");
  log(`DeliveryEscrow deployed: ${escrow.id} tx=${escrow.hash}`);

  const aa = await uploadWasm(deployer, path.join(wasmDir, "agent_account.wasm"));
  const policy = {
    agent_pubkey: agent.rawPublicKey(),
    token: USDC_SAC,
    escrow: escrow.id,
    per_tx_cap: 1_000_000n,
    window_cap: 5_000_000n,
    window_secs: 3600n,
    agent_expiry: 1893456000n,
    paused: false,
  };
  const policyScVal = StellarSdk.nativeToScVal(policy, {
    type: {
      agent_pubkey: ["symbol", "bytes"],
      token: ["symbol", "address"],
      escrow: ["symbol", "address"],
      per_tx_cap: ["symbol", "i128"],
      window_cap: ["symbol", "i128"],
      window_secs: ["symbol", "u64"],
      agent_expiry: ["symbol", "u64"],
      paused: ["symbol", "bool"],
    },
  });
  // Soroban struct maps must have symbol keys; nativeToScVal with "symbol" key type handles that.
  const agentAccount = await deploy(deployer, aa.wasmHash, [
    StellarSdk.xdr.ScVal.scvBytes(owner.rawPublicKey()),
    policyScVal,
  ], "deploy AgentAccount");
  log(`AgentAccount deployed: ${agentAccount.id} tx=${agentAccount.hash}`);

  const reg = await submitSoroban(seller, new StellarSdk.Contract(escrow.id).call(
    "register_seller", StellarSdk.Address.fromString(seller.publicKey()).toScVal()), "register seller");
  log(`seller registered tx=${reg.hash}`);

  const fund = await submitSoroban(deployer, new StellarSdk.Contract(USDC_SAC).call(
    "transfer",
    StellarSdk.Address.fromString(deployer.publicKey()).toScVal(),
    StellarSdk.Address.fromString(agentAccount.id).toScVal(),
    StellarSdk.nativeToScVal(10_000_000n, { type: "i128" })), "fund AgentAccount");
  log(`AgentAccount funded with 1 USDC tx=${fund.hash}`);

  const base = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "testnet.json"), "utf8"));
  const out = {
    ...base,
    deployedAt: new Date().toISOString(),
    deploymentMode: "fresh runtime deployment by scripts/setup-testnet.mjs",
    contracts: {
      deliveryEscrow: {
        contractId: escrow.id,
        wasmHash: esc.wasmHash.toString("hex"),
        wasmUploadTx: esc.hash,
        deployTx: escrow.hash,
        explorerUrl: `https://stellar.expert/explorer/testnet/contract/${escrow.id}`,
      },
      agentAccount: {
        contractId: agentAccount.id,
        wasmHash: aa.wasmHash.toString("hex"),
        wasmUploadTx: aa.hash,
        deployTx: agentAccount.hash,
        explorerUrl: `https://stellar.expert/explorer/testnet/contract/${agentAccount.id}`,
      },
    },
    accounts: {
      deployer: deployer.publicKey(),
      seller: seller.publicKey(),
      owner: owner.publicKey(),
      agent: agent.publicKey(),
      ownerPubkeyHex: owner.rawPublicKey().toString("hex"),
      agentPubkeyHex: agent.rawPublicKey().toString("hex"),
    },
    setupTxs: { usdcPathPaymentTx: buyTx, registerSellerTx: reg.hash, fundAgentAccountTx: fund.hash },
  };
  delete out.wp0Spike;
  fs.writeFileSync(RUNTIME, JSON.stringify(out, null, 2) + "\n");
  log("wrote deployments/runtime.json");
}

main().catch((e) => { console.error("[setup] ERROR:", e.message); process.exit(1); });

/**
 * Shared Stellar / Soroban helper module for the Quittance project.
 * @module lib/stellar
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execSync } from "node:child_process";
import * as StellarSdk from "@stellar/stellar-sdk";
const Transaction = StellarSdk.Transaction;

const { rpc, scValToNative, nativeToScVal, Address, Networks, Keypair, TransactionBuilder, Contract, Operation, SorobanCredentialsType, SorobanCredentials, hash } = StellarSdk;
const { rpc: rpcNs } = StellarSdk;

/* ──────────────────────────────────────────────
 * 1. Constants & deployment loading
 * ────────────────────────────────────────────── */

/** Absolute path to the repository root (two levels up from this file). */
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

/** Network passphrase for testnet. */
export const NETWORK_PASSPHRASE = Networks.TESTNET;

/**
 * Load deployment configuration.
 * Prefers `deployments/runtime.json` when it exists, otherwise falls back
 * to `deployments/testnet.json`.
 * @returns {object} Parsed deployment JSON.
 */
export function loadDeployments() {
  const base = path.join(ROOT, "deployments");
  const runtimePath = path.join(base, "runtime.json");
  const testnetPath = path.join(base, "testnet.json");

  const filePath = fs.existsSync(runtimePath) ? runtimePath : testnetPath;
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw);
}

/* ──────────────────────────────────────────────
 * 2. RPC & Horizon server helpers
 * ────────────────────────────────────────────── */

/**
 * Create an Soroban RPC server instance from the current deployment config.
 * @returns {rpc.Server}
 */
export function rpcServer() {
  const { rpcUrl } = loadDeployments();
  return new rpc.Server(rpcUrl, { allowHttp: true });
}

/**
 * Create a Horizon server instance from the current deployment config.
 * @returns {StellarSdk.Horizon.Server}
 */
export function horizonServer() {
  const { horizonUrl } = loadDeployments();
  return new StellarSdk.Horizon.Server(horizonUrl, { allowHttp: true });
}

/* ──────────────────────────────────────────────
 * 3. Keypair loading
 * ────────────────────────────────────────────── */

/** Valid role names for keypair resolution. */
const ROLES = ["deployer", "seller", "owner", "agent", "feepayer"];

/**
 * Load a Stellar keypair for the given role.
 *
 * Resolution order:
 *  1. Environment variable `QUITTANCE_<ROLE>_SECRET`
 *  2. File `<ROOT>/.keys/<role>.secret`
 *  3. `stellar keys secret quittance-<role>` CLI
 *
 * @param {string} role - One of "deployer","seller","owner","agent","feepayer".
 * @returns {Keypair}
 * @throws {Error} If no secret can be resolved.
 */
export function loadKeypair(role) {
  if (!ROLES.includes(role)) {
    throw new Error(`Invalid role "${role}". Must be one of: ${ROLES.join(", ")}`);
  }

  const envKey = `QUITTANCE_${role.toUpperCase()}_SECRET`;

  // (a) Environment variable
  const envSecret = process.env[envKey];
  if (envSecret) {
    return Keypair.fromSecret(envSecret.trim());
  }

  // (b) File on disk
  const keyFile = path.join(ROOT, ".keys", `${role}.secret`);
  if (fs.existsSync(keyFile)) {
    const secret = fs.readFileSync(keyFile, "utf-8").trim();
    if (secret) {
      return Keypair.fromSecret(secret);
    }
  }

  // (c) Stellar CLI
  try {
    const env = { ...process.env };
    const localBin = path.join(process.env.HOME || "", ".local", "bin");
    env.PATH = `${localBin}:${env.PATH || ""}`;
    const secret = execSync(`stellar keys secret quittance-${role}`, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
      .toString()
      .trim();
    if (secret && secret.startsWith("S")) {
      return Keypair.fromSecret(secret);
    }
  } catch {
    // CLI not available or key not found – fall through to error
  }

  throw new Error(
    `Could not resolve secret for role "${role}". ` +
      `Tried: env ${envKey}, file ${keyFile}, stellar CLI.`
  );
}

/* ──────────────────────────────────────────────
 * 4. Friendbot
 * ────────────────────────────────────────────── */

/**
 * Fund an account via the testnet friendbot.
 * Silently ignores "already funded" / "payment already exists" errors.
 * @param {string} pubKey - The public key (G...) to fund.
 * @returns {Promise<object|undefined>} Friendbot response or undefined if already funded.
 */
export async function friendbot(pubKey) {
  const url = `https://friendbot.stellar.org/?addr=${encodeURIComponent(pubKey)}`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text();
      // Ignore "already funded" responses
      if (body.includes("already funded") || body.includes("payment already exists")) {
        return undefined;
      }
      throw new Error(`Friendbot error (${res.status}): ${body}`);
    }
    return res.json();
  } catch (err) {
    if (err.message && err.message.includes("already funded")) {
      return undefined;
    }
    throw err;
  }
}

/* ──────────────────────────────────────────────
 * 5. ScVal helpers
 * ────────────────────────────────────────────── */

/**
 * Convert a Stellar account string (G...) to an ScVal Address.
 * @param {string} a - Stellar account address.
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
export function addr(a) {
  return new Address(a).toScVal();
}

/**
 * Convert a value to an i128 ScVal.
 * @param {bigint|number|string} v
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
export function i128(v) {
  return nativeToScVal(BigInt(v), { type: "i128" });
}

/**
 * Convert a value to a u64 ScVal.
 * @param {bigint|number|string} v
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
export function u64(v) {
  return nativeToScVal(BigInt(v), { type: "u64" });
}

/**
 * Convert a Buffer / Uint8Array to an ScVal bytes value.
 * @param {Buffer|Uint8Array} buf
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
export function bytes(buf) {
  return nativeToScVal(Buffer.from(buf), { type: "bytes" });
}

/**
 * Convert a string to an ScVal symbol.
 * @param {string} s
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
export function sym(s) {
  return nativeToScVal(s, { type: "symbol" });
}

/* ──────────────────────────────────────────────
 * 6. simulateRead
 * ────────────────────────────────────────────── */

/**
 * Simulate a read-only contract invocation and return the native return value.
 * @param {string} sourcePub - Source account public key.
 * @param {string} contractId - Contract ID (C...).
 * @param {string} method - Contract method name.
 * @param {import("@stellar/stellar-sdk").xdr.ScVal[]} argsArray - ScVal arguments.
 * @returns {*} Native JavaScript value returned by the contract.
 * @throws {Error} If simulation fails.
 */
export async function simulateRead(sourcePub, contractId, method, argsArray) {
  const server = rpcServer();
  const account = await server.getAccount(sourcePub);

  const contract = new Contract(contractId);
  const op = contract.call(method, ...argsArray);

  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);

  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(
      `simulateRead failed for ${contractId}.${method}: ${JSON.stringify(sim.error)}`
    );
  }

  return scValToNative(sim.result.retval);
}

/* ──────────────────────────────────────────────
 * 7. submitInvoke
 * ────────────────────────────────────────────── */

/**
 * Build, simulate, sign, submit, and poll a Soroban invoke transaction.
 *
 * @param {Keypair} sourceKeypair - Keypair to sign with.
 * @param {import("@stellar/stellar-sdk").xdr.Operation} operation - The operation to include.
 * @param {string} label - Human-readable label for error messages.
 * @returns {Promise<{ hash: string, returnValue: *, ledger: number }>}
 * @throws {Error} On simulation failure or transaction FAILED status.
 */
export async function submitInvoke(sourceKeypair, operation, label) {
  const server = rpcServer();
  const account = await server.getAccount(sourceKeypair.publicKey());

  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  // Simulate & assemble
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(
      `submitInvoke [${label}] simulation failed: ${JSON.stringify(sim.error)}`
    );
  }

  const assembledTx = rpc.assembleTransaction(tx, sim).build();
  assembledTx.sign(sourceKeypair);

  // Submit
  const sendResult = await server.sendTransaction(assembledTx);
  const txHash = sendResult.hash;

  // Poll
  const final = await pollTransaction(server, txHash);

  if (final.status === "FAILED") {
    const resultXdr = final.resultXdr
      ? Buffer.from(final.resultXdr, "base64").toString("base64")
      : "n/a";
    throw new Error(
      `submitInvoke [${label}] FAILED. hash=${txHash} resultXdr=${resultXdr}`
    );
  }

  const returnValue = scValToNative(final.returnValue);
  return { hash: txHash, returnValue, ledger: final.ledger };
}

/* ──────────────────────────────────────────────
 * 8. simulateAuth
 * ────────────────────────────────────────────── */

/**
 * Build an unsigned transaction and simulate it with recording auth enabled.
 *
 * @param {string} sourcePub - Source account public key.
 * @param {import("@stellar/stellar-sdk").xdr.Operation} operation - Operation to include.
 * @returns {Promise<{ tx: TransactionBuilder, sim: object, authEntries: import("@stellar/stellar-sdk").xdr.SorobanAuthorizationEntry[] }>}
 * @throws {Error} If simulation fails.
 */
export async function simulateAuth(sourcePub, operation) {
  const server = rpcServer();
  const account = await server.getAccount(sourcePub);

  const tx = new TransactionBuilder(account, {
    fee: "1000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx, {
    resourceConfig: {
      instructionLeeway: 10_000_000,
    },
  });

  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(
      `simulateAuth failed: ${JSON.stringify(sim.error)}`
    );
  }

  const authEntries = (sim.result && sim.result.auth) || [];
  return { tx, sim, authEntries };
}

/* ──────────────────────────────────────────────
 * 9. signContractAccountAuth
 * ────────────────────────────────────────────── */

/**
 * Encode an AccountSig struct as an ScVal map.
 *
 * The Soroban contract type:
 * ```rust
 * #[contracttype]
 * pub struct AccountSig {
 *     pub role: Role,
 *     pub signature: BytesN<64>,
 * }
 * ```
 *
 * Encoded as an ScMap with sorted keys:
 *   - "role"    → scvVec([scvSymbol(role)])
 *   - "signature" → scvBytes(sig)
 *
 * @param {string} role - "Agent" or "Owner".
 * @param {Buffer} sig - 64-byte Ed25519 signature.
 * @returns {import("@stellar/stellar-sdk").xdr.ScVal}
 */
function accountSigScVal(role, sig) {
  const xdr = StellarSdk.xdr;
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("role"), val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(role)]) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(Buffer.from(sig)) }),
  ]);
}

/**
 * Sign contract account authorization entries for the given account.
 *
 * For each auth entry whose credentials address matches `accountId`, this
 * function:
 *  1. Sets the signature expiration ledger.
 *  2. Builds the HashIdPreimage for Soroban authorization.
 *  3. Signs the payload with `signerKeypair`.
 *  4. Attaches the signature as an `AccountSig` ScVal.
 *
 * Entries for other addresses are returned unchanged.
 *
 * @param {import("@stellar/stellar-sdk").xdr.SorobanAuthorizationEntry[]} authEntries
 * @param {object} opts
 * @param {string} opts.accountId - The account address to match (G...).
 * @param {Keypair} opts.signerKeypair - Keypair used to sign.
 * @param {string} opts.role - "Agent" or "Owner".
 * @param {number} opts.expirationLedger - Ledger number for signature expiration.
 * @returns {import("@stellar/stellar-sdk").xdr.SorobanAuthorizationEntry[]}
 */
export function signContractAccountAuth(authEntries, { accountId, signerKeypair, role, expirationLedger }) {
  return authEntries.map((entry) => {
    // Deep-clone via XDR round-trip
    const clone = StellarSdk.xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());

    const creds = clone.credentials();
    const credsBody = creds.switch().name;

    let addressString;

    if (
      credsBody === "sorobanCredentialsAddress" ||
      credsBody === "sorobanCredentialsAddressV2"
    ) {
      const credsObj =
        credsBody === "sorobanCredentialsAddress"
          ? creds.address()
          : creds.addressV2();

      addressString = Address.fromScAddress(credsObj.address()).toString();
    } else {
      // Not an address-based credential – return unchanged
      return clone;
    }

    if (addressString !== accountId) {
      // Different account – return unchanged
      return clone;
    }

    // Build the credentials object for signing
    const credentials =
      credsBody === "sorobanCredentialsAddress"
        ? creds.address()
        : creds.addressV2();

    // Set expiration ledger on the credentials
    credentials.signatureExpirationLedger(expirationLedger);

    // Build the preimage
    const networkId = hash(Buffer.from(NETWORK_PASSPHRASE));

    const preimage = StellarSdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new StellarSdk.xdr.HashIdPreimageSorobanAuthorization({
        networkId,
        nonce: credentials.nonce(),
        signatureExpirationLedger: expirationLedger,
        invocation: clone.rootInvocation(),
      })
    );

    const payload = hash(preimage.toXDR());
    const signature = signerKeypair.sign(payload);

    // Attach the signature
    credentials.signature(accountSigScVal(role, signature));

    return clone;
  });
}

/* ──────────────────────────────────────────────
 * 10. rebuildWithAuth
 * ────────────────────────────────────────────── */

/**
 * Rebuild a transaction with updated auth entries on the first operation.
 *
 * @param {TransactionBuilder|Transaction} tx - The original transaction.
 * @param {import("@stellar/stellar-sdk").xdr.SorobanAuthorizationEntry[]} authEntries - Auth entries to set.
 * @returns {Transaction} New transaction with auth entries applied.
 */
export function rebuildWithAuth(tx, authEntries) {
  // Get the transaction envelope (clone)
  const txb = tx instanceof TransactionBuilder ? tx.clone() : new TransactionBuilder(
    tx.source,
    { fee: tx.fee, networkPassphrase: NETWORK_PASSPHRASE }
  );

  // If it's already a built Transaction, extract its operations
  if (tx instanceof TransactionBuilder) {
    // We need to rebuild from the built form
  }

  // Work with the built transaction's XDR
  const builtTx = tx instanceof TransactionBuilder ? tx.build() : tx;
  const envelope = builtTx.toEnvelope();

  // Clone the envelope
  const clonedEnvelope = StellarSdk.xdr.TransactionEnvelope.fromXDR(
    envelope.toXDR("base64"),
    "base64"
  );

  const v1 = clonedEnvelope.v1();
  const ops = v1.tx().operations();

  if (ops.length > 0) {
    const opBody = ops[0].body();
    const invokeOp = opBody.invokeHostFunctionOp();
    if (invokeOp) {
      invokeOp.auth(authEntries);
    }
  }

  return new Transaction(
    clonedEnvelope,
    NETWORK_PASSPHRASE
  );
}

/* ──────────────────────────────────────────────
 * 11. submitWithAuth
 * ────────────────────────────────────────────── */

/**
 * Simulate, sign, submit, and poll a transaction that already has auth entries.
 *
 * If simulation fails, returns `{ simError }` **without** throwing (callers
 * use this for expected policy rejections).
 *
 * @param {Keypair} sourceKeypair - Keypair to sign with.
 * @param {Transaction} txWithAuth - Pre-built transaction with auth entries.
 * @param {string} label - Human-readable label for logging.
 * @returns {Promise<{ hash?: string, returnValue?: *, ledger?: number, failed?: boolean, simError?: * }>}
 */
export async function submitWithAuth(sourceKeypair, txWithAuth, label) {
  const server = rpcServer();

  // Simulate
  const sim = await server.simulateTransaction(txWithAuth);

  if (rpc.Api.isSimulationError(sim)) {
    return { simError: sim.error };
  }

  // Assemble
  const assembledTx = rpc.assembleTransaction(txWithAuth, sim).build();
  assembledTx.sign(sourceKeypair);

  // Submit
  const sendResult = await server.sendTransaction(assembledTx);
  const txHash = sendResult.hash;

  // Poll
  const final = await pollTransaction(server, txHash);

  if (final.status === "FAILED") {
    return { hash: txHash, failed: true };
  }

  const returnValue = scValToNative(final.returnValue);
  return { hash: txHash, returnValue, ledger: final.ledger };
}

/* ──────────────────────────────────────────────
 * 12. Ledger helpers
 * ────────────────────────────────────────────── */

/**
 * Get the latest ledger number from the RPC server.
 * @returns {Promise<number>}
 */
export async function latestLedger() {
  const server = rpcServer();
  const latest = await server.getLatestLedger();
  return latest.sequence;
}

/* ──────────────────────────────────────────────
 * 13. Crypto & encoding helpers
 * ────────────────────────────────────────────── */

/**
 * Compute SHA-256 hash of a buffer.
 * @param {Buffer|Uint8Array} buf
 * @returns {Buffer} 32-byte hash.
 */
export function sha256(buf) {
  return crypto.createHash("sha256").update(Buffer.from(buf)).digest();
}

/**
 * Encode an object as a base64-encoded JSON string.
 * @param {*} obj - Any JSON-serializable object.
 * @returns {string} Base64-encoded JSON.
 */
export function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj), "utf-8").toString("base64");
}

/**
 * Decode a base64-encoded JSON string back to an object.
 * @param {string} str - Base64-encoded JSON string.
 * @returns {*} Decoded JavaScript value.
 */
export function decodeHeader(str) {
  return JSON.parse(Buffer.from(str, "base64").toString("utf-8"));
}

/* ──────────────────────────────────────────────
 * 14. USDC formatting
 * ────────────────────────────────────────────── */

/**
 * Convert a stroops amount (7 decimals) to a nicely formatted USDC string.
 * @param {number|string|bigint} stroops - Amount in stroops (1 USDC = 10_000_000).
 * @returns {string} Formatted string, e.g. "0.01", "1.5", "100".
 */
export function usdc(stroops) {
  const big = BigInt(stroops);
  const divisor = 10_000_000n;
  const whole = big / divisor;
  const frac = big % divisor;

  if (frac === 0n) {
    return whole.toString();
  }

  // Pad fractional part to 7 digits, then trim trailing zeros
  const fracStr = frac.toString().padStart(7, "0").replace(/0+$/, "");
  return `${whole}.${fracStr}`;
}

/* ──────────────────────────────────────────────
 * 15. Explorer URL helpers
 * ────────────────────────────────────────────── */

/**
 * Build a Stellar Expert explorer URL for a transaction.
 * @param {string} hash - Transaction hash.
 * @returns {string}
 */
export function explorerTx(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

/**
 * Build a Stellar Expert explorer URL for a contract.
 * @param {string} id - Contract ID (C...).
 * @returns {string}
 */
export function explorerContract(id) {
  return `https://stellar.expert/explorer/testnet/contract/${id}`;
}

/**
 * Build a Stellar Expert explorer URL for an account.
 * @param {string} g - Account public key (G...).
 * @returns {string}
 */
export function explorerAccount(g) {
  return `https://stellar.expert/explorer/testnet/account/${g}`;
}

/* ──────────────────────────────────────────────
 * Internal helpers
 * ────────────────────────────────────────────── */

/**
 * Poll the RPC server for a transaction until it reaches a terminal status.
 * @param {rpc.Server} server
 * @param {string} txHash
 * @param {number} [maxAttempts=30]
 * @param {number} [delayMs=2000]
 * @returns {Promise<object>} The final transaction response.
 */
async function pollTransaction(server, txHash, maxAttempts = 30, delayMs = 2000) {
  for (let i = 0; i < maxAttempts; i++) {
    const result = await server.getTransaction(txHash);

    if (result.status === "SUCCESS") {
      return result;
    }

    if (result.status === "FAILED") {
      return result;
    }

    // NOT_FOUND or still pending – wait and retry
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  throw new Error(`pollTransaction: timed out waiting for ${txHash}`);
}

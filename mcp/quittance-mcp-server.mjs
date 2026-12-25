#!/usr/bin/env node
/**
 * Quittance MCP Server (Model Context Protocol — stdio JSON-RPC 2.0)
 *
 * Exposes read-only x402 delivery-escrow receipt inspection and independent
 * offline cryptographic verification to MCP hosts (Claude Desktop, Cursor,
 * Antigravity, etc.). Zero extra npm dependencies, zero secret keys required.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = {
  name: 'quittance-mcp',
  version: '1.0.0',
};

const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

function readJson(relPath) {
  const abs = path.join(ROOT, relPath);
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function listReceiptIndex() {
  return readJson('docs/receipts/index.json');
}

function loadReceiptByFile(fileName) {
  const safe = path.basename(String(fileName || ''));
  if (!safe.endsWith('.json') || safe.includes('..')) {
    throw new Error(`Invalid receipt filename: ${fileName}`);
  }
  const idx = listReceiptIndex();
  if (!idx.some((r) => r.file === safe)) {
    throw new Error(`Unknown receipt file "${safe}". Available: ${idx.map((r) => r.file).join(', ')}`);
  }
  return readJson(`docs/receipts/${safe}`);
}

/**
 * Independently verifies a Quittance receipt JSON offline (zero RPC or secret key needed):
 * - Delegated agent Ed25519 signature over unsigned receipt JSON
 * - SHA-256 commitment / HTTP body / on-chain delivered hash consistency
 * - Policy cap invariant for BLOCKED-BY-POLICY receipts
 * - Required transaction hash presence per SLA status
 */
export function verifyReceiptOffline(receipt) {
  const checks = [];
  const push = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });

  // 1. Ed25519 signature over exact unsigned JSON serialization
  const { signature, ...unsigned } = receipt || {};
  let sigOk = false;
  try {
    sigOk =
      signature?.algorithm === 'ed25519' &&
      typeof signature.signer === 'string' &&
      signature.signer === receipt?.authorization?.agentPublicKey &&
      typeof signature.value === 'string' &&
      StellarSdk.Keypair.fromPublicKey(signature.signer).verify(
        Buffer.from(JSON.stringify(unsigned)),
        Buffer.from(signature.value, 'hex')
      );
  } catch {
    sigOk = false;
  }
  push('ed25519_signature', sigOk, sigOk ? `valid signature by ${signature.signer}` : 'signature mismatch or missing');

  // 2. Contract ID format checks
  const aaId = receipt?.contracts?.agentAccount?.id;
  const escId = receipt?.contracts?.deliveryEscrow?.id;
  push(
    'contract_ids_valid',
    Boolean(aaId && StellarSdk.StrKey.isValidContract(aaId) && escId && StellarSdk.StrKey.isValidContract(escId)),
    `AgentAccount=${aaId || 'missing'}, DeliveryEscrow=${escId || 'missing'}`
  );

  // 3. Policy scoping invariant
  const scopedOk = receipt?.authorization?.policy?.escrow === escId;
  push('policy_scopes_escrow', scopedOk, scopedOk ? 'agent policy scoped to this DeliveryEscrow' : 'escrow mismatch');

  // 4. Scenario-specific invariants
  const sla = receipt?.sla;
  const h = receipt?.hashes || {};
  if (sla === 'PASS') {
    const matchCommit = Boolean(h.commitHash && h.httpBodyHash === h.commitHash && h.deliveredHash === h.commitHash);
    push('commitment_hashes_match', matchCommit, `commit=${String(h.commitHash || '').slice(0, 12)}…`);
    push(
      'txs_present',
      Boolean(receipt?.transactions?.lock?.hash && receipt?.transactions?.release?.hash),
      `releasePath=${receipt?.releasePath}`
    );
    push(
      'x402_facilitated_payout',
      receipt?.releasePath === 'x402_facilitated' && receipt?.order?.payout === 'X402Facilitated',
      `payout=${receipt?.order?.payout}`
    );
  } else if (sla === 'FAIL-REFUNDED') {
    push(
      'commitment_mismatch_detected',
      Boolean(h.commitHash && h.httpBodyHash && h.httpBodyHash !== h.commitHash),
      'tampered HTTP body differs from pre-payment commitHash'
    );
    push(
      'refund_tx_present',
      Boolean(receipt?.transactions?.lock?.hash && receipt?.transactions?.refund?.hash),
      `status=${receipt?.order?.status}`
    );
  } else if (sla === 'BLOCKED-BY-POLICY') {
    const amt = BigInt(receipt?.purchase?.amountStroops || '0');
    const cap = BigInt(receipt?.authorization?.policy?.perTxCapStroops || '0');
    push('amount_exceeds_cap', amt > cap, `attempted=${amt} stroops > cap=${cap} stroops`);
    push(
      'rejected_no_lock',
      !receipt?.transactions?.lock && /PerTxCapExceeded/.test(receipt?.rejection?.contractError || ''),
      receipt?.rejection?.contractError || 'missing error'
    );
  } else {
    push('known_sla_state', false, `unknown sla=${sla}`);
  }

  // 5. Digest fingerprint of receipt for external citation
  const receiptSha256 = crypto.createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  const verified = checks.every((c) => c.pass);
  return {
    verified,
    sla,
    scenario: receipt?.scenario,
    orderId: receipt?.orderId,
    receiptSha256,
    checks,
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'quittance_list_receipts',
    description:
      'List all recorded Quittance x402 delivery-escrow demo receipts (happy path, policy block, SLA non-delivery refund).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'quittance_get_receipt',
    description:
      'Read the full signed JSON receipt for a recorded Quittance purchase (hashes, transactions, policy, human reason, Ed25519 signature).',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Receipt filename from quittance_list_receipts (e.g. "happy-4.json").',
        },
      },
      required: ['file'],
      additionalProperties: false,
    },
  },
  {
    name: 'quittance_verify_receipt_offline',
    description:
      'Independently verify a Quittance receipt offline: checks the delegated agent Ed25519 signature, SHA-256 commitment hashes, policy scoping, and SLA transaction invariants.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Receipt filename (e.g. "happy-4.json", "over-cap-blocked.json", "sla-fail-5.json").',
        },
      },
      required: ['file'],
      additionalProperties: false,
    },
  },
  {
    name: 'quittance_get_deployment',
    description:
      'Return canonical Stellar Testnet deployment metadata (AgentAccount, DeliveryEscrow, USDC SAC, x402 facilitator URL, and WP0 proof transaction).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createQuittanceMcpHandler() {
  async function callTool(name, args = {}) {
    switch (name) {
      case 'quittance_list_receipts':
        return textResult(listReceiptIndex());
      case 'quittance_get_receipt':
        return textResult(loadReceiptByFile(args.file));
      case 'quittance_verify_receipt_offline': {
        const receipt = loadReceiptByFile(args.file);
        return textResult(verifyReceiptOffline(receipt));
      }
      case 'quittance_get_deployment':
        return textResult(readJson('deployments/testnet.json'));
      default:
        return null;
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg && typeof msg === 'object' && 'id' in msg ? msg.id : null,
        error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    if (!hasId) return null;

    try {
      if (msg.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      }
      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } };
      }
      if (msg.method === 'tools/call') {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        if (typeof params.name !== 'string') {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: JSON_RPC_ERRORS.INVALID_PARAMS, message: 'tools/call requires string params.name' },
          };
        }
        try {
          const res = await callTool(params.name, params.arguments || {});
          if (res === null) {
            return {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: JSON_RPC_ERRORS.INVALID_PARAMS, message: `Unknown tool: ${params.name}` },
            };
          }
          return { jsonrpc: '2.0', id: msg.id, result: res };
        } catch (err) {
          return { jsonrpc: '2.0', id: msg.id, result: textResult(err?.message || String(err), true) };
        }
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: JSON_RPC_ERRORS.METHOD_NOT_FOUND, message: `Method not found: ${msg.method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: JSON_RPC_ERRORS.INTERNAL_ERROR, message: err?.message || String(err) },
      };
    }
  }

  return { handleMessage, callTool };
}

export function startStdioServer() {
  const { handleMessage } = createQuittanceMcpHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON' },
      });
      return;
    }
    const res = await handleMessage(parsed);
    if (res !== null) write(res);
  });

  rl.on('close', () => process.exit(0));
  process.stderr.write(`[quittance-mcp] v${SERVER_INFO.version} ready on stdio (read-only receipt verifier)\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}

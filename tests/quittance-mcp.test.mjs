import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_PROTOCOL_VERSION,
  ROOT,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  createQuittanceMcpHandler,
  verifyReceiptOffline,
} from '../mcp/quittance-mcp-server.mjs';

const MCP_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mcp/quittance-mcp-server.mjs');

describe('verifyReceiptOffline on real recorded Testnet receipts', () => {
  test('verifies happy-4.json (Scenario A PASS, x402_facilitated)', () => {
    const r = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/receipts/happy-4.json'), 'utf8'));
    const res = verifyReceiptOffline(r);
    assert.equal(res.verified, true, JSON.stringify(res.checks));
    assert.equal(res.sla, 'PASS');
  });

  test('verifies over-cap-blocked.json (Scenario B BLOCKED-BY-POLICY)', () => {
    const r = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/receipts/over-cap-blocked.json'), 'utf8'));
    const res = verifyReceiptOffline(r);
    assert.equal(res.verified, true, JSON.stringify(res.checks));
    assert.equal(res.sla, 'BLOCKED-BY-POLICY');
  });

  test('verifies sla-fail-5.json (Scenario C FAIL-REFUNDED)', () => {
    const r = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/receipts/sla-fail-5.json'), 'utf8'));
    const res = verifyReceiptOffline(r);
    assert.equal(res.verified, true, JSON.stringify(res.checks));
    assert.equal(res.sla, 'FAIL-REFUNDED');
  });

  test('rejects tampered receipt (invalid Ed25519 signature & hash mismatch)', () => {
    const r = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/receipts/happy-4.json'), 'utf8'));
    const tampered = structuredClone(r);
    tampered.purchase.reason = 'tampered reason after signing';
    tampered.hashes.httpBodyHash = '0'.repeat(64);
    const res = verifyReceiptOffline(tampered);
    assert.equal(res.verified, false);
    assert.equal(res.checks.find((c) => c.name === 'ed25519_signature').pass, false);
    assert.equal(res.checks.find((c) => c.name === 'commitment_hashes_match').pass, false);
  });
});

describe('Quittance MCP server protocol & spawned stdio', () => {
  test('handles initialize, ping, notifications, tools/list, and tools/call', async () => {
    const { handleMessage } = createQuittanceMcpHandler();
    const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.deepEqual(init.result.serverInfo, SERVER_INFO);
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.deepEqual((await handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});

    const list = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(list.result.tools.length, TOOL_DEFINITIONS.length);

    const listed = await handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'quittance_list_receipts', arguments: {} },
    });
    assert.equal(JSON.parse(listed.result.content[0].text).length, 3);

    const dep = await handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'quittance_get_deployment', arguments: {} },
    });
    assert.equal(JSON.parse(dep.result.content[0].text).releasePath, 'x402_facilitated');

    const badFile = await handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'quittance_get_receipt', arguments: { file: '../package.json' } },
    });
    assert.equal(badFile.result.isError, true);

    const unknownTool = await handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'quittance_nope', arguments: {} },
    });
    assert.equal(unknownTool.error.code, -32602);
  });

  test('real spawned stdio process verifies happy-4.json and survives parse error -32700', async () => {
    const child = spawn(process.execPath, [MCP_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = [];
    let buf = '';
    const done = new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(buf.slice(0, idx)));
          buf = buf.slice(idx + 1);
          if (lines.length === 3) resolve();
        }
      });
      child.on('error', reject);
      child.stderr.on('data', () => {});
    });

    child.stdin.write('{broken\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'quittance_verify_receipt_offline', arguments: { file: 'happy-4.json' } },
      }) + '\n'
    );

    await done;
    child.stdin.end();

    assert.equal(lines[0].error.code, -32700);
    assert.equal(lines[1].result.serverInfo.name, 'quittance-mcp');
    const verified = JSON.parse(lines[2].result.content[0].text);
    assert.equal(verified.verified, true);
    assert.equal(verified.sla, 'PASS');
  });
});

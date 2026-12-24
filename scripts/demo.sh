#!/usr/bin/env bash
# Quittance one-command demo (Stellar Testnet only).
#   ./scripts/demo.sh            run setup (if needed) + scenarios A, B, C + receipt verification
#   ./scripts/demo.sh --fresh    deploy fresh contracts and keys first
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

PORT="${PORT:-4021}"
LOG_DIR="receipts"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/demo-output.log"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 22+ is required (found $(node --version))" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "==> Installing npm dependencies"
  npm install --no-audit --no-fund
fi

echo "==> Preparing Stellar Testnet deployment"
node scripts/setup-testnet.mjs "$@"

echo "==> Starting local x402 seller on port $PORT"
pkill -f "node server/seller.mjs" 2>/dev/null || true
node server/seller.mjs > /tmp/quittance-seller.log 2>&1 &
SELLER_PID=$!
cleanup() {
  kill "$SELLER_PID" 2>/dev/null || true
  wait "$SELLER_PID" 2>/dev/null || true
}
trap cleanup EXIT

for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$PORT/health" > /dev/null; then break; fi
  sleep 1
done
curl -sf "http://127.0.0.1:$PORT/health" > /dev/null || { echo "seller failed to start"; cat /tmp/quittance-seller.log; exit 1; }

rm -f receipts/index.json

run() {
  echo
  echo "=================================================================="
  echo "$1"
  echo "=================================================================="
  shift
  "$@"
}

{
  run "Scenario A — happy path: delegated agent purchase, escrow lock, x402 release, receipt" \
    node cli/agent.mjs buy --scenario happy --city jakarta --reason "user asked for market risk brief for jakarta" --seller "http://127.0.0.1:$PORT"

  run "Scenario B — policy guardrail: agent tries to spend above the owner's per-tx cap" \
    node cli/agent.mjs buy --scenario over-cap --city jakarta --reason "agent attempts purchase above owner per-tx cap" --seller "http://127.0.0.1:$PORT"

  run "Scenario C — non-delivery refund: seller returns data that does not match its commitment" \
    node cli/agent.mjs buy --scenario sla-fail --city singapore --reason "agent buys brief but seller returns corrupted data" --seller "http://127.0.0.1:$PORT"

  run "Independent verification of all receipts against live Stellar Testnet RPC" \
    node scripts/verify-receipt.mjs --all
} 2>&1 | grep -v -i "dotenv_parent_resolution" | grep -v "^  +\[settings\]" | grep -v "^$" | tee "$LOG"

if grep -q "ALL RECEIPTS VERIFIED" "$LOG"; then
  echo
  echo "Demo complete. Receipts are in receipts/. Open the viewer at http://127.0.0.1:$PORT/ while the seller runs,"
  echo "or serve the folder: npx serve . and open /web/."
  echo "Contracts:"
  node -e 'const fs=require("fs");const f=fs.existsSync("deployments/runtime.json")?"deployments/runtime.json":"deployments/testnet.json";const d=JSON.parse(fs.readFileSync(f));console.log("  AgentAccount   ", d.contracts.agentAccount.explorerUrl);console.log("  DeliveryEscrow ", d.contracts.deliveryEscrow.explorerUrl);'
else
  echo "Demo verification failed — see $LOG" >&2
  exit 1
fi

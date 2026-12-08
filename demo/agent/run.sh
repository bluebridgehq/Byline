#!/usr/bin/env bash
# Runs Claude Code as the byline-agent machine account: it writes a small docs change in the demo
# repo, opens a signed PR, then uses Byline's MCP tools (`byline mcp`) to read the check, pay its own
# deposit when Byline asks, and ask Byline to recheck.
# Usage: demo/agent/run.sh   (paths can be overridden with the E2E_* variables in demo/e2e/run.ts)
set -euo pipefail

BYLINE_DIR=$(cd "$(dirname "$0")/../.." && pwd)
AGENT_DIR=${E2E_AGENT_DIR:-$HOME/Hackatons/byline-demo-agent}
WALLET=${E2E_OWNER_WALLET:-$HOME/byline-wallets/agent-owner.export}
KEY=${E2E_AGENT_KEY:-$HOME/.ssh/byline_agent_1646_ed25519}
GH_TOKEN=$(cat "${E2E_AGENT_TOKEN:-$HOME/byline-wallets/byline-agent.token}")
export GH_TOKEN
BRANCH=${AGENT_BRANCH:-agent/$(date -u +%Y%m%d%H%M%S)}

cd "$AGENT_DIR"
git fetch -q upstream main
git checkout -q -B "$BRANCH" upstream/main

prompt=$(sed -e "s|{{BRANCH}}|$BRANCH|g" -e "s|{{WALLET}}|$WALLET|g" -e "s|{{BYLINE}}|$BYLINE_DIR|g" \
  "$BYLINE_DIR/demo/agent/task.md")

# Byline's MCP server gets the owner's wallet and a 10 CCD cap; the agent never sees the wallet.
mcp_config=$(cat <<JSON
{"mcpServers":{"byline":{"command":"pnpm","args":["--silent","--dir","$BYLINE_DIR","cli","mcp",
"--wallet","$WALLET","--key","$KEY","--github","byline-agent","--max-deposit","10"],"env":{"GH_TOKEN":"\${GH_TOKEN}"}}}}
JSON
)

claude -p "$prompt" \
  --mcp-config "$mcp_config" \
  --permission-mode acceptEdits \
  --allowedTools "Read" "Edit" "Write" "Glob" \
  "Bash(git add:*)" "Bash(git commit:*)" "Bash(git push:*)" "Bash(git status:*)" "Bash(git diff:*)" \
  "Bash(git rev-parse:*)" "Bash(gh pr create:*)" "Bash(gh pr comment:*)" "Bash(gh pr view:*)" \
  "Bash(gh api:*)" "Bash(sleep:*)" \
  "mcp__byline__byline_status" "mcp__byline__byline_pr_check" "mcp__byline__byline_pay_deposit" \
  "mcp__byline__byline_recheck"

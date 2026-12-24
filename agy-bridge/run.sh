#!/usr/bin/env bash
set -euo pipefail

# Persist ~/.gemini (OAuth & CLI state) inside /data/.gemini
mkdir -p /data/.gemini
if [ ! -L /root/.gemini ]; then
  rm -rf /root/.gemini
  ln -s /data/.gemini /root/.gemini
fi

export AGY_BRIDGE_CONFIG="/data/agy-assist-bridge.json"
export AGY_BRIDGE_BACKEND="cli"
export AGY_BRIDGE_HOST="0.0.0.0"
export AGY_BRIDGE_PORT="8766"

if [ -f /data/options.json ]; then
  TOKEN="$(jq -r '.api_token // empty' /data/options.json)"
  MODEL="$(jq -r '.default_model // empty' /data/options.json)"
  if [ -n "$TOKEN" ]; then
    export AGY_BRIDGE_TOKEN="$TOKEN"
  fi
  if [ -n "$MODEL" ]; then
    export AGY_BRIDGE_MODEL="$MODEL"
  fi
fi

cd /app
exec node /app/server.mjs

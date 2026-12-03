#!/bin/bash
# Puts the CoinGecko key from the clipboard into .env without ever printing it, then makes one test request.
# Copy the key (on the iPhone works too: Universal Clipboard), then run:  bash scripts/set-key.sh
set -euo pipefail
cd "$(dirname "$0")/.."
key="$(pbpaste | tr -d '[:space:]')"
if [[ ! "$key" =~ ^CG-[A-Za-z0-9]{10,}$ ]]; then
  echo "The clipboard does not hold a CoinGecko key (expected CG-...). Nothing written."
  exit 1
fi
umask 077
{
  echo "COINGECKO_API_KEY=$key"
  echo "COINGECKO_PLAN=${1:-pro}"
} > .env
chmod 600 .env
echo "Key written to .env (${#key} characters)."
code=$(curl -s -o /dev/null -w '%{http_code}' -H "x-cg-pro-api-key: $key" \
  "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/XhA6oYjFSpe8HxhFJJopxxFAQKcQmEwHZXF6DRJpump/pools?page=1")
echo "Test request to the pro API: HTTP $code (200 means the key works)."
pbcopy < /dev/null # clear the clipboard

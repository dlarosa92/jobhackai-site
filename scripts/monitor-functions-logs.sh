#!/bin/bash
# Monitor Cloudflare Pages Functions logs in real-time
# Usage: ./scripts/monitor-functions-logs.sh

# Pinned, quiet wrangler: every call goes through wrangler_pinned.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../app/scripts/lib/wrangler-env.sh"

echo "🔍 Monitoring Cloudflare Pages Functions logs..."
echo "Press Ctrl+C to stop"
echo ""

# Use wrangler to tail logs (requires wrangler Pages deployment)
cd app
wrangler_pinned pages deployment tail --project-name=jobhackai-site


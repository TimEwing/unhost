#!/usr/bin/env bash
# Build the unhost page and publish it to the host (default: root@134.209.141.54, unhost.tim.fish).
#
#   deploy/deploy.sh                 build against $KW_KERNEL_RELEASE, then rsync and reload nginx
#   NODE=/path/to/node24/bin deploy/deploy.sh
#
# Needs Node 24 + pnpm (corepack) on this machine; the host only needs nginx (static files).
# The release must match this checkout's kwemu ABI: build from the commit the release was cut from.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${UNHOST_HOST:-root@134.209.141.54}"
WEBROOT="${UNHOST_WEBROOT:-/var/www/unhost}"
export KW_LOCAL=0
export KW_KERNEL_RELEASE="${KW_KERNEL_RELEASE:-v0.2.0-261127-3b71fa5}"
[ -n "${NODE:-}" ] && export PATH="$NODE:$PATH"
node --version | grep -q '^v24\.' || { echo "need Node 24 on PATH (set NODE=dir)" >&2; exit 1; }
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

(cd web && pnpm install --frozen-lockfile && pnpm build)

# Nitro keeps index.html inside its renderer; the host serves the output statically, so write it out.
(cd web/.output && node --input-type=module -e '
const m = await import("./server/_chunks/renderer-template.mjs");
const r = m.default({ req: {} });
(await import("node:fs")).writeFileSync("public/index.html", await new Response(r.body).text());
')

# Host recipes' bundles (web/public/host/<name>.sh fetch them from /host/<name>/): built here, not committed.
mkdir -p web/.output/public/host/flok
[ -n "$(ls deploy/hosts/flok/out/*.tgz 2>/dev/null)" ] || deploy/hosts/flok/build.sh
cp deploy/hosts/flok/out/*.tgz web/.output/public/host/flok/

# Never sync a broken output over the live root (rsync --delete).
head -c 15 web/.output/public/index.html | grep -qi '^<!doctype html' || { echo "web/.output/public/index.html missing or not HTML; not deploying" >&2; exit 1; }
[ -n "$(ls web/.output/public/distros/*.erofs 2>/dev/null)" ] || { echo "no distro images in the output; not deploying" >&2; exit 1; }
rsync -a --delete web/.output/public/ "$HOST:$WEBROOT/"
ssh "$HOST" "chmod -R a+rX '$WEBROOT' && nginx -t && systemctl reload nginx"
# The signaling server (deploy/signal): copied and restarted when it changed.
if ! ssh "$HOST" "cmp -s /opt/unhost/signal/server.mjs -" < deploy/signal/server.mjs; then
	scp -q deploy/signal/server.mjs "$HOST:/opt/unhost/signal/server.mjs"
	ssh "$HOST" "systemctl restart unhost-signal && systemctl is-active unhost-signal"
fi
echo "deployed $KW_KERNEL_RELEASE to $HOST:$WEBROOT"

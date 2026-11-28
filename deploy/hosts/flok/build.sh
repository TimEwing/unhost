#!/usr/bin/env bash
# Build the Flok bundle the guest's `host flok` downloads (web/public/host/flok.sh):
# flok-web installed with npm, its router patched to run under a path prefix,
# packed as one .tgz. Output: deploy/hosts/flok/out/flok-web-<version>.tgz,
# which deploy.sh publishes at /host/flok/ (it is not committed).
#
# Why the patch: the guest preview serves a guest port at /vm/<id>/<port>/,
# and Flok's client router (react-router, created for "/") shows its 404 page
# there. Its createBrowserRouter call gets a basename read from the location
# at run time, so the same bundle works at "/" too.
#
# Needs Node and npm (any recent version: the packages are plain JavaScript).
set -euo pipefail
cd "$(dirname "$0")"
FLOK_WEB=1.3.0            # 1.3.1 depends on an unpublished @flok-editor/server-middleware@1.3.1
VERSION="$FLOK_WEB-unhost1"  # bump the suffix when the patch changes (and FLOK_VERSION in flok.sh)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd "$work" && echo '{"private":true}' > package.json \
	&& npm install --no-fund --no-audit --omit=dev --ignore-scripts "flok-web@$FLOK_WEB" >/dev/null)

node --input-type=module - "$work/node_modules/flok-web/dist/assets" <<'EOF'
import fs from "node:fs";
import path from "node:path";
const dir = process.argv[2];
const files = fs.readdirSync(dir).filter((f) => /^index-.*\.js$/.test(f));
const needle = '=P([{path:"/",errorElement';
let patched = 0;
for (const f of files) {
	const p = path.join(dir, f);
	const s = fs.readFileSync(p, "utf8");
	const n = s.split(needle).length - 1;
	if (n === 0) continue;
	if (n !== 1) throw new Error(`${f}: ${n} router calls, expected 1`);
	// q=P([...]) becomes q=((r)=>P(r,{basename}))([...]): the call's own closing paren now ends the wrapper's.
	const basename = '(location.pathname.match(/^\\/vm\\/[\\w-]+\\/\\d+/)||["/"])[0]';
	fs.writeFileSync(p, s.replace(needle, `=((r)=>P(r,{basename:${basename}}))([{path:"/",errorElement`));
	patched++;
}
if (patched !== 1) throw new Error(`patched ${patched} router calls in ${dir}, expected 1 (a new flok-web build? update the needle)`);
console.log("router basename patch: ok");
EOF

mkdir -p out
tar -czf "out/flok-web-$VERSION.tgz" -C "$work" package.json node_modules
ls -la "out/flok-web-$VERSION.tgz"

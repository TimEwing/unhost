#!/usr/bin/env bash
# Build the Flok bundle the guest's `host flok` downloads (web/public/host/flok.sh):
# flok-web installed with npm, its router patched to run under a path prefix,
# packed as one .tgz. Output: deploy/hosts/flok/out/flok-web-<version>.tgz,
# which deploy.sh publishes at /host/flok/ (it is not committed).
#
# Why the patches: the guest preview serves a guest port at /vm/<id>/<port>/.
# 1. Flok's client router (react-router, created for "/") shows its 404 page
#    there: its createBrowserRouter call gets a basename read from the location
#    at run time, so the same bundle works at "/" too.
# 2. Each target's iframe (src=/frames/<target>) gets the same prefix, else
#    Hydra and Strudel never load and nothing evaluates.
# 3. Strudel's prebake also loads the full Dirt-Samples library, and saw/sqr/tri/sin
#    alias the waveforms (Flok 1.3.0's Strudel predates those names).
#
# Needs Node and npm (any recent version: the packages are plain JavaScript).
set -euo pipefail
cd "$(dirname "$0")"
FLOK_WEB=1.3.0            # 1.3.1 depends on an unpublished @flok-editor/server-middleware@1.3.1
VERSION="$FLOK_WEB-unhost3"  # bump the suffix when the patch changes (and FLOK_VERSION in flok.sh)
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

// Each web target (Hydra, Strudel, ...) runs in an iframe at /frames/<target>, a root path that
// leaves /vm/<id>/<port>/ (nginx: 404, so nothing evaluated). Prefix it the same way.
const frameNeedle = "src:`/frames/${n}`";
let framesPatched = 0;
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
	const p = path.join(dir, f);
	const s = fs.readFileSync(p, "utf8");
	const n = s.split(frameNeedle).length - 1;
	if (!n) continue;
	fs.writeFileSync(p, s.split(frameNeedle).join("src:`${(location.pathname.match(/^\\/vm\\/[\\w-]+\\/\\d+/)||[\"\"])[0]}/frames/${n}`"));
	framesPatched += n;
}
if (framesPatched !== 1) throw new Error(`patched ${framesPatched} target iframes, expected 1 (update frameNeedle)`);
console.log("target iframe patch: ok");

// Strudel's default sounds. Flok 1.3.0 bundles an older Strudel: it prebakes a trimmed Dirt-Samples
// and names its waveforms only triangle/square/sawtooth/sine. Add the full Dirt-Samples library and
// the short names newer Strudel (strudel.cc, nudel) accepts. (Newer built-ins such as the sbd synth
// kick need a newer Strudel, i.e. Flok built from source.)
const bakeNeedle = 'return Promise.all([d(`${e}/tidal-drum-machines.json`)';
const aliasNeedle = "try{await Promise.all([$(),D(),I()])}";
let baked = 0;
for (const f of fs.readdirSync(dir).filter((f) => /^strudel-.*\.js$/.test(f))) {
	const p = path.join(dir, f);
	let s = fs.readFileSync(p, "utf8");
	if (!s.includes(bakeNeedle)) continue;
	if (s.split(bakeNeedle).length !== 2 || s.split(aliasNeedle).length !== 2) throw new Error(`${f}: prebake needles not unique`);
	s = s.replace(bakeNeedle, 'return Promise.all([d("github:tidalcycles/dirt-samples"),d(`${e}/tidal-drum-machines.json`)');
	// allSettled: a sample map that fails to download must not skip the aliases (Flok only warned anyway)
	s = s.replace(aliasNeedle, "try{await Promise.allSettled([$(),D(),I()]);const m=globalThis.soundMap,v=m&&m.get&&m.get();if(v)for(const[a,b]of[[\"saw\",\"sawtooth\"],[\"sqr\",\"square\"],[\"tri\",\"triangle\"],[\"sin\",\"sine\"]])if(v[b]&&!v[a])m.setKey(a,v[b])}");
	fs.writeFileSync(p, s);
	baked++;
}
if (baked !== 1) throw new Error(`patched ${baked} Strudel prebakes, expected 1 (update bakeNeedle)`);
console.log("strudel sounds patch: ok");
EOF

mkdir -p out
tar -czf "out/flok-web-$VERSION.tgz" -C "$work" package.json node_modules
ls -la "out/flok-web-$VERSION.tgz"

# host recipe: Flok (https://flok.cc), a collaborative live-coding editor
# (Strudel, Hydra, Mercury, ... evaluated in each player's browser). Run by
# `host flok` (host.sh), with fetch, share and $BASE defined.
#
# The guest gets a prebuilt flok-web (deploy/hosts/flok/build.sh: npm
# install, plus a router basename so it works under /vm/<id>/<port>/) from
# $BASE/flok/, and runs it under Node (the kw shim installs Node on first
# use). Everything stays on this machine's disk, so the next start is fast.
FLOK_VERSION=1.3.0-unhost3
FLOK_PORT=3000
dir="$HOME/.unhost/flok"
up() { curl -fso /dev/null "http://127.0.0.1:$FLOK_PORT/" 2>/dev/null || wget -qO /dev/null "http://127.0.0.1:$FLOK_PORT/" 2>/dev/null; }

if ! up; then
	if [ "$(cat "$dir/.version" 2>/dev/null)" != "$FLOK_VERSION" ]; then
		say "Getting Flok $FLOK_VERSION..."
		rm -rf "$dir" && mkdir -p "$dir"
		fetch "$BASE/flok/flok-web-$FLOK_VERSION.tgz" | tar -xz -C "$dir"
		echo "$FLOK_VERSION" > "$dir/.version"
	fi
	command -v node >/dev/null 2>&1 && [ -d "$HOME/.local/share/node" ] || say "Installing Node (first time only, about a minute)..."
	node --version >/dev/null
	say "Starting Flok..."
	cd "$dir"
	setsid node node_modules/flok-web/bin/flok-web.js -H 127.0.0.1 -P "$FLOK_PORT" > "$dir/flok.log" 2>&1 < /dev/null &
	i=0
	until up; do
		i=$((i + 1))
		[ $i -lt 180 ] || { echo "host: Flok did not start; see $dir/flok.log" >&2; tail -5 "$dir/flok.log" >&2; exit 1; }
		sleep 1
	done
fi
# One session for everyone who joins (Flok's front page would give each visitor a new one).
# Kept on this machine's disk, so a re-hosted jam keeps its session name.
[ -s "$dir/.session" ] || echo "jam-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')" > "$dir/.session"
# targets: the panes a new session starts with (Flok reads them from the link's hash).
share "$FLOK_PORT" flok "/s/$(cat "$dir/.session")#targets=strudel,hydra"

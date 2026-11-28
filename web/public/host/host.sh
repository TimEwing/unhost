#!/bin/sh
# host: start a server in this machine and share it with a link that people
# in other browsers can open (unhost). Installed by the page at boot
# (web/src/unhost/page.ts); recipes are fetched from the page's origin, so a
# new option is a new file there (web/public/host/<name>.sh + index.txt).
#
#   host                  list what can be hosted
#   host <name>           start it and print the join link (e.g. host flok)
#   host share PORT NAME [PATH]  share a server you started yourself on PORT
#                         (PATH: the page everyone opens, default /)
#   host stop PORT        stop sharing PORT
#   host status           what is shared, and the link
set -e
ORIGIN="${UNHOST_ORIGIN:-__UNHOST_ORIGIN__}"
BASE="$ORIGIN/host"
CONTROL_PORT=7070

fetch() { curl -fsSL "$1" 2>/dev/null || wget -qO- "$1"; }
page() {
	# One request to the page over vsock (web/src/unhost/host.ts); prints its answer.
	out=$(printf '%s\n' "$*" | kwbox vsock connect "$CONTROL_PORT" 2>/dev/null) || {
		echo "host: the page did not answer on vsock port $CONTROL_PORT (is this an unhost page?)" >&2; return 1; }
	case "$out" in
		ok*) printf '%s\n' "${out#ok}" | sed 's/^ //' ;;
		*) echo "host: ${out#err }" >&2; return 1 ;;
	esac
}
say() { printf '\033[1m%s\033[0m\n' "$*"; }

share() {
	port=$1 name=$2 path=${3:-/}
	out=$(page share "$port" "$name" "$path") || exit 1
	url=${out%% *}
	case "$url" in https://*) ;; *) echo "host: the page gave no join link (got: $out)" >&2; exit 1 ;; esac
	echo
	say "Hosting $name from this browser tab."
	echo "  Join link (send it to the others):"
	printf '  \033[1;32m%s\033[0m\n' "$url"
	echo "  It is also open here in the Browser window. Keep this tab open: the session lives in it."
	echo "  Stop sharing: host stop $port"
}

cmd="${1:-list}"
case "$cmd" in
	list|-h|--help|help)
		echo "usage: host <name>   start <name> in this machine and print a link others can join"
		echo "       host share PORT NAME [PATH] | host stop PORT | host status"
		echo
		echo "available:"
		fetch "$BASE/index.txt" | sed 's/^/  /' || echo "  (could not reach $BASE/index.txt)"
		;;
	share)
		[ -n "$2" ] || { echo "usage: host share PORT NAME" >&2; exit 2; }
		share "$2" "${3:-app}" "${4:-/}"
		;;
	stop|unshare)
		[ -n "$2" ] || { echo "usage: host stop PORT" >&2; exit 2; }
		page unshare "$2" >/dev/null && echo "host: stopped sharing port $2"
		;;
	status)
		page status
		;;
	*)
		case "$cmd" in *[!a-z0-9-]*) echo "host: not a name: $cmd" >&2; exit 2 ;; esac
		recipe=$(fetch "$BASE/$cmd.sh") || { echo "host: nothing called '$cmd' to host (try: host list)" >&2; exit 1; }
		# A recipe starts its server and ends with: share PORT NAME [PATH]
		export ORIGIN BASE
		eval "$recipe"
		;;
esac

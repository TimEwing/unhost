// SPDX-License-Identifier: MIT
// unhost: what boot.ts calls. Keeps the fork's changes to boot.ts to a few
// lines (merges from upstream stay easy).
//
// - Once user space runs, the page writes the guest's `host` command
//   (/host/host.sh on this origin, with the origin filled in) to
//   ~/.local/bin/host (on the guest's PATH). Recipes are
//   fetched by it at run time from /host/<name>.sh, so a new host option is
//   one more file in web/public/host/ (and a line in its index.txt).
// - ?host=<name> types `host <name>` into the first terminal once that is
//   installed: the link that starts a jam is the same path as typing it.
// - When the guest shares a port (host.ts), the page opens that port's
//   preview here and shows the join link.
import { openPreview } from "../preview.ts";
import { KW } from "../kw.ts";
import { attachHost, isHosting, setShareHandler, currentJoinUrl, type HostVm } from "./host.ts";

interface ExecVm extends HostVm {
	exec(path: string, args: string[], opts?: object): Promise<{ stdout: string | Uint8Array; stderr: string | Uint8Array; exitCode: number | null }>;
}
interface Ui { toast(msg: string, o?: { action?: string; run?: () => void; ms?: number }): number; hostLog(line: string): void }

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** ?host=<name>, read when this module loads: the page tidies its URL during boot, before the guest is up. */
const HOST_PARAM = new URLSearchParams(location.search).get("host");
const text = (b: string | Uint8Array) => (typeof b === "string" ? b : new TextDecoder().decode(b));

/** The banner line under "Apps" (boot.ts notes()). */
export const HOST_NOTE = "type host flok to host a Flok jam others can join";

export function unhostAttach(vm: HostVm | null, ui?: Ui): void {
	attachHost(vm);
	if (ui) setShareHandler((port, path) => {
		openPreview(port, path);
		const url = currentJoinUrl();
		if (!url) return;
		ui.hostLog(`[unhost] sharing guest port ${port}: ${url}`);
		ui.toast(`Hosting: ${url}`, { action: "Copy link", run: () => { void navigator.clipboard?.writeText(url); }, ms: 20_000 });
	});
}

/** Autosuspend must not stop a machine others are connected to (boot.ts). */
export const unhostKeepsRunning = (): string | null => (isHosting() ? "this machine is hosting (host): others are connected to it" : null);

export async function unhostGuestReady(vm: ExecVm, ui: Ui): Promise<void> {
	try {
		const res = await fetch("/host/host.sh", { cache: "no-cache" });
		if (!res.ok) throw new Error(`/host/host.sh: ${res.status}`);
		const script = (await res.text()).replaceAll("__UNHOST_ORIGIN__", location.origin);
		// ~/.local/bin is on the guest's PATH (the kw shims install there too). Not sudo: its first run reads
		// its files lazily from the distro image and can take long enough that ?host= seemed to do nothing.
		const install = 'mkdir -p "$HOME/.local/bin" && printf "%s" "$1" > "$HOME/.local/bin/host" && chmod 755 "$HOME/.local/bin/host"';
		const r = await vm.exec("/bin/sh", ["-c", install, "sh", script]);
		if (r.exitCode !== 0) throw new Error(text(r.stderr).trim() || `exit ${r.exitCode}`);
	} catch (e) {
		ui.hostLog(`[unhost] could not install the host command: ${(e as Error).message}`);
		return;
	}
	const want = HOST_PARAM;
	if (want && NAME.test(want)) {
		const term = (KW as unknown as { term?: { send(s: string): void } }).term;
		term?.send(`host ${want}\r`);
	}
}

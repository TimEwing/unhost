// SPDX-License-Identifier: MIT
// unhost: the hosting side. A guest server shared from this page (`host
// flok` in the guest, which asks over vsock, or KW.share.add() by hand) gets
// a join link, /?join=<room>. A joiner's browser opens a WebRTC connection to
// this page (signal.ts finds it); each data channel it opens, labelled
// tcp:<port>, becomes vm.connect(port) on the guest's loopback (channel.ts),
// for the shared ports only. So the guest's server answers browsers on other
// machines, with no server of ours in between once they are connected.
//
// The room id is sha256 of a secret this browser keeps (localStorage), so the
// link stays the same across reloads and nobody else can take the room over.
//
// The guest asks over vsock port CONTROL_PORT, one line per connection:
//   share <port> <label> [path]  -> "ok <join url>" (path: what everyone opens, default /)
//   unshare <port>        -> "ok"
//   status                -> "ok <join url or -> <port>:<label>..."
// and gets "err <message>" when that fails.
import type { ByteDuplex } from "../../../js/core/http.ts";
import type { VsockConnection, VsockListener } from "../../../js/core/vsock.ts";
import { duplexOver, portOfLabel } from "./channel.ts";
import { ICE_SERVERS, SignalClient, randomHex, type SignalData, type SignalMsg } from "./signal.ts";

/** The vsock port the guest's `host` command talks to (host.sh: kwbox vsock connect). */
export const CONTROL_PORT = 7070;
/** Joiners at once, and guest connections one joiner may have open. */
const MAX_PEERS = 16;
const MAX_CHANNELS_PER_PEER = 64;
const SECRET_KEY = "unhost-host-secret";

/** What hosting needs of the kernel handle. */
export interface HostVm {
	connect(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex>;
	vsock?: { listen(port: number): VsockListener };
}

/** A shared guest port, its name, and the path everyone opens (e.g. one Flok session, so all join the same one). */
export interface Share { port: number; label: string; path: string }

interface Peer { pc: RTCPeerConnection; channels: number; ctl: RTCDataChannel | null }

let vm: HostVm | null = null;
let control: VsockListener | null = null;
let client: SignalClient | null = null;
let roomP: Promise<string> | null = null;
let room: string | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
const shares = new Map<number, Share>();
const peers = new Map<string, Peer>();
let onChange: () => void = () => {};

const log = (m: string) => console.info(`[unhost] ${m}`);

/** Serve this kernel handle (boot.ts, once user space runs; null once it stopped). */
export function attachHost(handle: HostVm | null, changed?: () => void): void {
	if (changed) onChange = changed;
	vm = handle;
	if (!handle) { control?.close(); control = null; stopHosting(); return; }
	if (!control && handle.vsock) {
		control = handle.vsock.listen(CONTROL_PORT);
		void serveControl(control);
	}
}

/** Something is shared: the page should keep running (autosuspend, boot.ts). */
export const isHosting = (): boolean => shares.size > 0;
export const hostedShares = (): Share[] => [...shares.values()];
export const joinUrl = (r: string): string => `${location.origin}/?join=${r}`;
export const currentJoinUrl = (): string | null => (room ? joinUrl(room) : null);

/** Share a guest port; resolves to the join link once the signaling server gave the room. */
export async function addShare(port: number, label: string, path = "/"): Promise<string> {
	if (!(port > 0 && port < 65536)) throw new Error(`not a port: ${port}`);
	if (!/^[\w.-]{1,32}$/.test(label)) throw new Error(`a label is 1-32 letters, digits, '.', '_' or '-': ${label}`);
	if (!/^\/[\w./~%?#=&,+-]{0,200}$/.test(path)) throw new Error(`not a path: ${path}`);
	shares.set(port, { port, label, path });
	broadcastInfo();
	onChange();
	try {
		return joinUrl(await ensureRoom());
	} catch (e) {
		shares.delete(port);
		onChange();
		throw e;
	}
}

export function removeShare(port: number): void {
	shares.delete(port);
	broadcastInfo();
	if (!shares.size) stopHosting();
	onChange();
}

function secret(): string {
	let s = "";
	try { s = localStorage.getItem(SECRET_KEY) ?? ""; } catch { /* storage blocked */ }
	if (!/^[0-9a-f]{64}$/.test(s)) {
		s = randomHex(32);
		try { localStorage.setItem(SECRET_KEY, s); } catch { /* the link then changes on reload */ }
	}
	return s;
}

function ensureRoom(): Promise<string> {
	if (roomP) return roomP;
	clearTimeout(retry);
	const c = (client = new SignalClient());
	roomP = new Promise<string>((resolve, reject) => {
		c.onmessage = (m) => {
			if (m.t === "room") { room = m.room; log(`hosting room ${m.room}`); resolve(m.room); onChange(); }
			else if (m.t === "error" && !room) reject(new Error(m.message));
			else onSignal(m);
		};
		c.onclose = (why) => {
			if (client !== c) return;
			reject(new Error(`signaling closed: ${why}`));
			client = null; roomP = null; room = null;
			onChange();
			// Joiners already connected keep their WebRTC connections; new ones need the room again.
			if (shares.size) retry = setTimeout(() => { void ensureRoom().catch((e: Error) => log(e.message)); }, 3000);
		};
		c.opened.then(() => c.send({ t: "host", secret: secret() }), reject);
	});
	roomP.catch(() => {});
	return roomP;
}

function stopHosting(): void {
	clearTimeout(retry);
	const c = client;
	client = null; roomP = null; room = null;
	c?.close();
	for (const [id, p] of peers) { p.pc.close(); peers.delete(id); }
}

function onSignal(m: SignalMsg): void {
	if (m.t === "peer") newPeer(m.peer);
	else if (m.t === "gone") { peers.get(m.peer)?.pc.close(); peers.delete(m.peer); }
	else if (m.t === "signal" && m.peer) void fromPeer(m.peer, m.data);
}

function newPeer(id: string): void {
	if (peers.size >= MAX_PEERS) { log(`refused a joiner: ${MAX_PEERS} already`); return; }
	const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
	const peer: Peer = { pc, channels: 0, ctl: null };
	peers.set(id, peer);
	pc.onicecandidate = (e) => client?.send({ t: "signal", peer: id, data: { ice: e.candidate ? e.candidate.toJSON() : null } });
	pc.onconnectionstatechange = () => {
		log(`joiner ${id}: ${pc.connectionState}`);
		if (pc.connectionState === "failed" || pc.connectionState === "closed") { pc.close(); peers.delete(id); }
	};
	pc.ondatachannel = (e) => {
		const dc = e.channel;
		if (dc.label === "ctl") {
			peer.ctl = dc;
			dc.onopen = () => dc.send(JSON.stringify(info()));
			return;
		}
		const port = portOfLabel(dc.label);
		if (port === null || !shares.has(port) || peer.channels >= MAX_CHANNELS_PER_PEER) {
			dc.onopen = () => dc.close();
			return;
		}
		peer.channels++;
		void serveChannel(dc, port).finally(() => { peer.channels--; });
	};
}

async function fromPeer(id: string, data: SignalData): Promise<void> {
	const p = peers.get(id);
	if (!p) return;
	try {
		if ("sdp" in data) {
			await p.pc.setRemoteDescription(data.sdp);
			if (data.sdp.type === "offer") {
				await p.pc.setLocalDescription(await p.pc.createAnswer());
				client?.send({ t: "signal", peer: id, data: { sdp: p.pc.localDescription!.toJSON() } });
			}
		} else if (data.ice) await p.pc.addIceCandidate(data.ice);
	} catch (e) {
		log(`joiner ${id}: ${(e as Error).message}`);
	}
}

/** One joiner's guest connection: the channel and vm.connect(port), piped both ways. */
async function serveChannel(dc: RTCDataChannel, port: number): Promise<void> {
	const d = duplexOver(dc);
	const h = vm;
	if (!h) { d.reset("the host's machine is not running"); return; }
	let g: ByteDuplex;
	try {
		g = await h.connect(port);
	} catch (e) {
		d.reset(`nothing answered on the host's port ${port}`);
		return;
	}
	await Promise.allSettled([d.readable.pipeTo(g.writable), g.readable.pipeTo(d.writable)]);
	await d.closed;
}

const info = () => ({ t: "info", shares: hostedShares() });

function broadcastInfo(): void {
	const msg = JSON.stringify(info());
	for (const p of peers.values()) if (p.ctl?.readyState === "open") p.ctl.send(msg);
}

// ---- the guest's control connection (vsock) ----

async function serveControl(listener: VsockListener): Promise<void> {
	for (;;) {
		const conn = await listener.accept();
		if (!conn) return;
		void answer(conn);
	}
}

async function readLine(conn: VsockConnection, max = 1024): Promise<string> {
	const reader = conn.readable.getReader();
	const dec = new TextDecoder();
	let text = "";
	try {
		while (!text.includes("\n") && text.length < max) {
			const { done, value } = await reader.read();
			if (done) break;
			text += dec.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return (text.split("\n")[0] ?? "").trim();
}

async function answer(conn: VsockConnection): Promise<void> {
	let reply: string;
	try {
		const [cmd, ...args] = (await readLine(conn)).split(/\s+/);
		if (cmd === "share") {
			const url = await addShare(Number(args[0]), args[1] || "app", args[2] || "/");
			reply = `ok ${url}`;
			onShareFromGuest(Number(args[0]), args[2] || "/");
		} else if (cmd === "unshare") {
			removeShare(Number(args[0]));
			reply = "ok";
		} else if (cmd === "status") {
			reply = `ok ${currentJoinUrl() ?? "-"} ${hostedShares().map((s) => `${s.port}:${s.label}`).join(" ")}`.trim();
		} else reply = `err unknown command: ${cmd}`;
	} catch (e) {
		reply = `err ${(e as Error).message}`;
	}
	const w = conn.writable.getWriter();
	try { await w.write(reply + "\n"); await w.close(); } catch { /* the guest went away */ }
	conn.close();
}

/** boot.ts sets this: what the page does when the guest shares a port (open its preview, say the link). */
let onShareFromGuest: (port: number, path: string) => void = () => {};
export function setShareHandler(fn: (port: number, path: string) => void): void { onShareFromGuest = fn; }

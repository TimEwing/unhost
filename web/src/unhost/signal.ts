// SPDX-License-Identifier: MIT
// unhost: the signaling client. Two browsers find each other through the
// page origin's /signal/ (deploy/signal/server.mjs), which only relays the
// WebRTC offer, answer and ICE candidates between a room's host and its
// joiners; the guest's traffic then goes browser to browser.
//
// Messages are JSON, one per WebSocket message:
//   host -> server   {t:"host", secret}          claim the room sha256(secret)
//   server -> host   {t:"room", room}            the room id joiners use
//   joiner -> server {t:"join", room}
//   server -> joiner {t:"joined", peer}
//   server -> host   {t:"peer", peer} / {t:"gone", peer}
//   either way       {t:"signal", peer?, data}   relayed (the host names the peer)
//   server -> any    {t:"error", message} / {t:"bye"} (the host left)

/** Public STUN servers: enough for most home networks. There is no TURN relay, so strict NATs may fail (said on the join page). */
export const ICE_SERVERS: RTCIceServer[] = [
	{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

export type SignalMsg =
	| { t: "room"; room: string }
	| { t: "joined"; peer: string }
	| { t: "peer"; peer: string }
	| { t: "gone"; peer: string }
	| { t: "signal"; peer?: string; data: SignalData }
	| { t: "error"; message: string }
	| { t: "bye" };

export type SignalData =
	| { sdp: RTCSessionDescriptionInit }
	| { ice: RTCIceCandidateInit | null };

export const signalUrl = (): string => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/signal/`;

export class SignalClient {
	readonly #ws: WebSocket;
	readonly opened: Promise<void>;
	onmessage: (m: SignalMsg) => void = () => {};
	onclose: (why: string) => void = () => {};

	constructor(url = signalUrl()) {
		this.#ws = new WebSocket(url);
		this.opened = new Promise((resolve, reject) => {
			this.#ws.onopen = () => resolve();
			this.#ws.onerror = () => reject(new Error(`could not reach the signaling server (${url})`));
		});
		this.opened.catch(() => {});
		this.#ws.onmessage = (e) => {
			let m: SignalMsg;
			try { m = JSON.parse(String(e.data)) as SignalMsg; } catch { return; }
			this.onmessage(m);
		};
		this.#ws.onclose = (e) => this.onclose(e.reason || `closed (${e.code})`);
	}

	send(m: object): void {
		if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(m));
	}

	close(): void { try { this.#ws.close(); } catch { /* closed */ } }
}

/** Random bytes as hex. */
export const randomHex = (bytes: number): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

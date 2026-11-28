// SPDX-License-Identifier: MIT
// unhost: a byte stream (the SDK's ByteDuplex, what vm.connect() returns)
// over one RTCDataChannel, so a guest TCP connection can cross between two
// browsers. One channel per connection, reliable and ordered.
//
// Data channels are message based and have no half-close, which HTTP over
// fetchOver() and WebSockets need (a request is written, then the response
// read). So every message starts with one type byte:
//   0 DATA  the rest is payload (at most MAX_PAYLOAD bytes per message)
//   1 EOF   the sender's writable closed: the receiver's readable ends
//   2 RESET the sender gave up: both directions fail
// The channel itself is closed once both sides sent EOF, or on RESET.
// Writes wait while more than HIGH_WATER bytes are queued in the channel
// (bufferedamountlow), so a fast guest cannot grow the browser's buffer.
import type { ByteDuplex } from "../../../js/core/http.ts";

const DATA = 0, EOF = 1, RESET = 2;
/** 16 KiB per message is what every browser's SCTP stack delivers without splitting. */
const MAX_PAYLOAD = 16 * 1024 - 1;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

export interface ChannelDuplex extends ByteDuplex {
	/** Settles once the channel is closed (both EOFs, a RESET, or the connection went away). */
	readonly closed: Promise<void>;
	/** Fail both directions now and tell the other side. */
	reset(why?: string): void;
}

/** Wrap a data channel (open, or still connecting) as a byte stream. */
export function duplexOver(dc: RTCDataChannel): ChannelDuplex {
	dc.binaryType = "arraybuffer";
	dc.bufferedAmountLowThreshold = LOW_WATER;
	let rc!: ReadableStreamDefaultController<Uint8Array>;
	let readDone = false, wroteEof = false, dead = false;
	let markClosed!: () => void;
	const closed = new Promise<void>((r) => { markClosed = r; });

	const opened = dc.readyState === "open" ? Promise.resolve() : new Promise<void>((resolve, reject) => {
		dc.addEventListener("open", () => resolve(), { once: true });
		dc.addEventListener("close", () => reject(new Error("the connection to the host closed")), { once: true });
	});
	opened.catch(() => {});

	const fail = (err: Error) => {
		if (dead) return;
		dead = true;
		if (!readDone) { readDone = true; try { rc.error(err); } catch { /* already done */ } }
		try { dc.close(); } catch { /* closed */ }
	};
	const finishIfDone = () => { if (readDone && wroteEof && !dead) { dead = true; try { dc.close(); } catch { /* closed */ } } };
	const sendCtl = (t: number) => { try { if (dc.readyState === "open") dc.send(Uint8Array.of(t)); } catch { /* closed */ } };

	const readable = new ReadableStream<Uint8Array>({
		start(c) { rc = c; },
		cancel() { readDone = true; finishIfDone(); },
	});
	dc.addEventListener("message", (e: MessageEvent<ArrayBuffer>) => {
		const b = new Uint8Array(e.data);
		if (!b.length) return;
		if (b[0] === DATA) { if (!readDone && b.length > 1) rc.enqueue(b.slice(1)); }
		else if (b[0] === EOF) { if (!readDone) { readDone = true; rc.close(); } finishIfDone(); }
		else fail(new Error("the other side reset the connection"));
	});
	dc.addEventListener("close", () => {
		if (!readDone) { readDone = true; try { rc.error(new Error("the connection closed")); } catch { /* done */ } }
		dead = true;
		markClosed();
	});

	const drained = () => new Promise<void>((resolve) => {
		const done = () => { dc.removeEventListener("bufferedamountlow", done); dc.removeEventListener("close", done); resolve(); };
		dc.addEventListener("bufferedamountlow", done);
		dc.addEventListener("close", done);
	});
	const writable = new WritableStream<Uint8Array>({
		async write(chunk) {
			await opened;
			for (let off = 0; off < chunk.length; off += MAX_PAYLOAD) {
				if (dc.readyState !== "open") throw new Error("the connection closed");
				if (dc.bufferedAmount > HIGH_WATER) await drained();
				const part = chunk.subarray(off, off + MAX_PAYLOAD);
				const msg = new Uint8Array(part.length + 1);
				msg[0] = DATA;
				msg.set(part, 1);
				dc.send(msg);
			}
		},
		async close() {
			await opened;
			sendCtl(EOF);
			wroteEof = true;
			finishIfDone();
		},
		abort() { sendCtl(RESET); fail(new Error("aborted")); },
	});
	return {
		readable, writable, closed,
		reset(why = "reset") { sendCtl(RESET); fail(new Error(why)); },
	};
}

/** The label a guest connection's channel carries: the guest port it is for. */
export const tcpLabel = (port: number): string => `tcp:${port}`;
export const portOfLabel = (label: string): number | null => {
	const m = /^tcp:(\d{1,5})$/.exec(label);
	const p = m ? Number(m[1]) : NaN;
	return p > 0 && p < 65536 ? p : null;
};

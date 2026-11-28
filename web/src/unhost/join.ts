// SPDX-License-Identifier: MIT
// unhost: the joining side (/?join=<room>). No kernel boots here: this page
// connects to the host's browser over WebRTC (signal.ts, then one data
// channel per guest connection, channel.ts) and hands the guest preview
// (preview.ts) a "remote machine" whose connect() and fetch() go over those
// channels. The host's server (Flok, say) then loads in an iframe at
// /vm/<id>/<port>/, through this browser's service worker, as the host sees
// it in their own preview.
//
// The pages a host shares run in this origin, like the host's own preview:
// open join links from people you trust.
import type { ByteDuplex } from "../../../js/core/http.ts";
import { attachPreview, previewReady, previewUrl } from "../preview.ts";
import { fetchOver } from "../sdk.ts";
import { duplexOver, tcpLabel } from "./channel.ts";
import { ICE_SERVERS, SignalClient } from "./signal.ts";
import type { Share } from "./host.ts";

/** How long the browsers may take to find a path to each other. */
const CONNECT_MS = 30_000;

const css = `
	html, body { margin: 0; height: 100%; background: #0b0b0c; color: #e8e8e8; font: 14px/1.5 system-ui, sans-serif; }
	#uh-bar { position: fixed; inset: 0 0 auto 0; height: 34px; display: flex; align-items: center; gap: 12px; padding: 0 12px;
		background: #151517; border-bottom: 1px solid #2a2a2e; font-size: 13px; z-index: 2; }
	#uh-bar b { font-weight: 600; } #uh-bar .dim { color: #9a9aa2; } #uh-bar a { color: #8ab4ff; margin-left: auto; white-space: nowrap; }
	#uh-tabs { display: flex; gap: 4px; } #uh-tabs button { font: inherit; font-size: 12px; color: #e8e8e8; background: #232327; border: 1px solid #34343a; border-radius: 5px; padding: 1px 8px; cursor: pointer; }
	#uh-tabs button.on { background: #3a3a42; border-color: #6a6a75; }
	#uh-dot { width: 8px; height: 8px; border-radius: 50%; background: #777; flex: none; }
	#uh-dot.ok { background: #3ecf8e; } #uh-dot.bad { background: #ff6166; }
	#uh-frame { position: fixed; inset: 34px 0 0 0; width: 100%; height: calc(100% - 34px); border: 0; background: #000; }
	#uh-msg { max-width: 36rem; margin: 22vh auto 0; padding: 0 1.5rem; }
	#uh-load { color: #f0c36a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } #uh-load.ready { color: #3ecf8e; }
	#uh-strip { position: fixed; top: 33px; left: 0; right: 0; height: 2px; z-index: 3; overflow: hidden; }
	#uh-strip::after { content: ""; position: absolute; inset: 0 auto 0 -40%; width: 40%; background: #f0c36a; animation: uh-slide 1.2s linear infinite; }
	@keyframes uh-slide { to { left: 100%; } }
	#uh-msg h1 { font-size: 1.3rem; font-weight: 600; margin: 0 0 .5rem; } #uh-msg p { color: #b8b8c0; }
`;

export async function runJoin(room: string): Promise<void> {
	document.title = "Joining · unhost";
	const style = document.createElement("style");
	style.textContent = css;
	document.head.append(style);
	document.getElementById("root")?.remove();
	const hostOwn = `${location.origin}/?host=flok`;
	document.body.innerHTML = `<div id="uh-bar"><span id="uh-dot"></span><b>unhost</b><span class="dim" id="uh-status">connecting to the host…</span><span id="uh-load"></span><span id="uh-tabs"></span>` +
		`<a href="${hostOwn}" target="_blank" rel="noopener">Host your own jam ↗</a></div>` +
		`<div id="uh-msg"><h1>Joining a session hosted in someone's browser</h1><p id="uh-detail">Finding the host…</p></div>`;
	const $ = (id: string) => document.getElementById(id)!;
	const status = (text: string, state: "" | "ok" | "bad" = "") => { $("uh-status").textContent = text; $("uh-dot").className = state; };
	const detail = (text: string) => { const d = document.getElementById("uh-detail"); if (d) d.textContent = text; };
	const fail = (title: string, why: string) => {
		status(title, "bad");
		document.getElementById("uh-frame")?.remove();
		const msg = document.getElementById("uh-msg") ?? Object.assign(document.createElement("div"), { id: "uh-msg" });
		msg.innerHTML = `<h1></h1><p></p><p><a href="${hostOwn}">Host your own instead</a> · <a href="">Try again</a></p>`;
		msg.querySelector("h1")!.textContent = title;
		msg.querySelector("p")!.textContent = why;
		document.body.append(msg);
	};

	if (typeof RTCPeerConnection !== "function") { fail("This browser has no WebRTC", "Joining needs WebRTC (any current Chrome, Firefox or Safari)."); return; }
	if (!/^[0-9a-f]{16,64}$/.test(room)) { fail("Not a join link", `"${room}" is not a room id.`); return; }

	const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
	const sig = new SignalClient();
	const ctl = pc.createDataChannel("ctl");
	let shown = false;

	const connectTimer = setTimeout(() => {
		if (pc.connectionState !== "connected")
			fail("Could not connect to the host", "The two browsers found each other but no network path between them. Some networks (strict NATs, corporate firewalls) block direct connections; there is no relay yet. Try another network, or host your own.");
	}, CONNECT_MS);

	pc.onicecandidate = (e) => sig.send({ t: "signal", data: { ice: e.candidate ? e.candidate.toJSON() : null } });
	pc.onconnectionstatechange = () => {
		if (pc.connectionState === "connected") { clearTimeout(connectTimer); status("connected to the host's browser", "ok"); detail("Connected. Loading…"); }
		else if (pc.connectionState === "failed") fail("The connection to the host failed", "The direct connection between your browsers broke or could not be made.");
		else if (pc.connectionState === "disconnected") status("connection to the host interrupted…", "bad");
	};
	sig.onmessage = async (m) => {
		try {
			if (m.t === "joined") {
				detail("Found the host. Connecting browser to browser…");
				await pc.setLocalDescription(await pc.createOffer());
				sig.send({ t: "signal", data: { sdp: pc.localDescription!.toJSON() } });
			} else if (m.t === "signal") {
				if ("sdp" in m.data) await pc.setRemoteDescription(m.data.sdp);
				else if (m.data.ice) await pc.addIceCandidate(m.data.ice);
			} else if (m.t === "error") fail("Could not join", m.message);
			else if (m.t === "bye" && !shown) fail("The host left", "The browser hosting this session closed or reloaded before you connected.");
			else if (m.t === "bye") status("the host left (signaling); the page works while the direct connection lasts", "bad");
		} catch (e) {
			fail("Could not join", (e as Error).message);
		}
	};
	sig.onclose = () => { if (pc.connectionState !== "connected") fail("Lost the signaling server", "Reload to try again."); };

	const connect = (port: number): Promise<ByteDuplex> => new Promise((resolve, reject) => {
		if (pc.connectionState !== "connected") { reject(new Error("not connected to the host")); return; }
		const dc = pc.createDataChannel(tcpLabel(port));
		const d = duplexOver(dc);
		dc.addEventListener("open", () => resolve(d), { once: true });
		dc.addEventListener("close", () => reject(new Error(`the host refused port ${port} (not shared, or nothing listens)`)), { once: true });
	});
	/** One tab per shared server when the host shares several; the first opens. */
	let current = 0;
	const renderTabs = (list: Share[]) => {
		const tabs = $("uh-tabs");
		tabs.replaceChildren();
		if (list.length < 2) return;
		for (const s of list) {
			const b = document.createElement("button");
			b.textContent = s.label;
			b.className = s.port === (current || list[0]!.port) ? "on" : "";
			b.onclick = () => {
				current = s.port;
				const f = document.getElementById("uh-frame") as HTMLIFrameElement | null;
				if (f) f.src = previewUrl(s.port, s.path || "/");
				renderTabs(list);
			};
			tabs.append(b);
		}
	};
	const remote = { connect, fetch: (input: string, init?: RequestInit) => fetchOver((port) => connect(port), input, init) };

	ctl.onmessage = async (e) => {
		let m: { t?: string; shares?: Share[] };
		try { m = JSON.parse(String(e.data)); } catch { return; }
		if (m.t !== "info" || !m.shares) return;
		const s = m.shares[0];
		if (!s) { status("the host is not sharing anything right now", "bad"); return; }
		renderTabs(m.shares);
		if (shown) return;
		shown = true;
		document.title = `${s.label} · hosted in a browser · unhost`;
		status(`${s.label}, hosted in someone's browser`, "ok");
		attachPreview(remote);
		try {
			await previewReady();
		} catch (err) {
			fail("This browser cannot show it", (err as Error).message);
			return;
		}
		document.getElementById("uh-msg")?.remove();
		const frame = document.createElement("iframe");
		frame.id = "uh-frame";
		frame.allow = "autoplay; microphone; midi; fullscreen; clipboard-read; clipboard-write";
		frame.src = previewUrl(s.port, s.path || "/");
		document.body.append(frame);
		watchTargets(frame);
	};

	try {
		await sig.opened;
	} catch (e) {
		fail("Could not reach the signaling server", (e as Error).message);
		return;
	}
	sig.send({ t: "join", room });
}

/**
 * Flok's targets (Strudel, Hydra, ...) each load in an iframe inside the shared page, and here their
 * code arrives through the host's browser, so they take a while; code evaluated before then fails
 * ("sound not found"). Say what is still loading in the bar, with a strip under it, until each is
 * usable: Strudel once its sound list exists and stopped growing, others once their frame loaded
 * and drew a canvas. A page that is not Flok shows nothing here.
 */
function watchTargets(frame: HTMLIFrameElement): void {
	const label = document.getElementById("uh-load")!;
	const strip = Object.assign(document.createElement("div"), { id: "uh-strip" });
	document.body.append(strip);
	const t0 = Date.now();
	const sounds = new Map<string, { n: number; since: number }>();
	const STABLE_MS = 3000;
	const tick = () => {
		if (!frame.isConnected) { strip.remove(); return; }
		let nested: HTMLIFrameElement[] = [];
		try { nested = [...(frame.contentDocument?.querySelectorAll("iframe") ?? [])]; } catch { /* not ours */ }
		const targets = nested.map((f) => {
			const name = /\/frames\/([\w-]+)/.exec(f.getAttribute("src") ?? "")?.[1] ?? "target";
			let ready = false, note = "";
			try {
				const w = f.contentWindow as (Window & { soundMap?: { get(): Record<string, unknown> } }) | null;
				const doc = f.contentDocument;
				if (name === "strudel") {
					const n = w?.soundMap?.get ? Object.keys(w.soundMap.get()).length : 0;
					const prev = sounds.get(name);
					if (!prev || prev.n !== n) sounds.set(name, { n, since: Date.now() });
					ready = n > 0 && Date.now() - sounds.get(name)!.since >= STABLE_MS;
					note = n ? `${n} sounds` : "";
				} else ready = doc?.readyState === "complete" && !!doc.querySelector("canvas");
			} catch { /* a frame between navigations */ }
			return { name, ready, note };
		});
		if (!targets.length) {
			// Flok's page itself still loading, or a page without targets: say nothing after a while.
			if (Date.now() - t0 > 60_000) { strip.remove(); label.textContent = ""; return; }
			label.textContent = `loading… ${Math.round((Date.now() - t0) / 1000)}s`;
			setTimeout(tick, 1000);
			return;
		}
		const all = targets.every((t) => t.ready);
		const parts = targets.map((t) => `${t.name}${t.note ? ` (${t.note})` : ""}${t.ready ? "" : "…"}`);
		if (all) {
			label.className = "ready";
			label.textContent = `ready: ${parts.join(", ")} · evaluate with Ctrl+Enter`;
			strip.remove();
			return;
		}
		label.className = "";
		label.textContent = `loading ${parts.filter((_, i) => !targets[i]!.ready).join(", ")} · ${Math.round((Date.now() - t0) / 1000)}s · wait before evaluating`;
		setTimeout(tick, 1000);
	};
	setTimeout(tick, 1000);
}

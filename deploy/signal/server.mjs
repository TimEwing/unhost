// unhost signaling: introduces a host's browser to its joiners so they can
// open a WebRTC connection; after that, no traffic passes through here.
// Protocol: web/src/unhost/signal.ts. Behind nginx at wss://<origin>/signal/,
// listening on 127.0.0.1 only. Nothing is stored; a room lives as long as
// its host's WebSocket.
//
//   node server.mjs   (env: PORT=5002, ORIGINS=https://unhost.tim.fish[,...])
import { createHash, randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 5002);
const ORIGINS = new Set((process.env.ORIGINS || "https://unhost.tim.fish").split(",").map((s) => s.trim()).filter(Boolean));
const MAX_MSG = 64 * 1024;          // an SDP is a few KiB
const MAX_ROOMS = 500;
const MAX_PEERS_PER_ROOM = 32;
const MAX_CONNS = 2000;
const IDLE_MS = 2 * 60 * 1000;      // a joiner that never got connected
const PING_MS = 30 * 1000;

/** room -> { host: ws, peers: Map<peerId, ws> } */
const rooms = new Map();
const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT, maxPayload: MAX_MSG });
const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const log = (m) => console.log(new Date().toISOString(), m);

wss.on("connection", (ws, req) => {
	if (!ORIGINS.has(req.headers.origin ?? "") || wss.clients.size > MAX_CONNS) { ws.close(1008, "origin not allowed"); return; }
	ws.alive = true;
	ws.on("pong", () => { ws.alive = true; });
	const idle = setTimeout(() => { if (!ws.role) ws.close(1000, "idle"); }, IDLE_MS);
	ws.on("message", (raw) => {
		let m;
		try { m = JSON.parse(String(raw)); } catch { return ws.close(1003, "not json"); }
		if (!m || typeof m.t !== "string") return;
		if (m.t === "host" && !ws.role) {
			if (typeof m.secret !== "string" || !/^[0-9a-f]{64}$/.test(m.secret)) return send(ws, { t: "error", message: "bad secret" });
			const room = createHash("sha256").update(m.secret).digest("hex").slice(0, 32);
			const old = rooms.get(room);
			if (old) old.host.close(4000, "replaced by a newer connection of the same host");
			else if (rooms.size >= MAX_ROOMS) return send(ws, { t: "error", message: "the signaling server is full" });
			rooms.set(room, { host: ws, peers: old?.peers ?? new Map() });
			ws.role = "host"; ws.room = room;
			clearTimeout(idle);
			send(ws, { t: "room", room });
			log(`host up ${room.slice(0, 8)}`);
		} else if (m.t === "join" && !ws.role) {
			const r = typeof m.room === "string" ? rooms.get(m.room) : undefined;
			if (!r) return send(ws, { t: "error", message: "nobody is hosting that link right now (the host's tab may be closed)" });
			if (r.peers.size >= MAX_PEERS_PER_ROOM) return send(ws, { t: "error", message: "that session is full" });
			const peer = randomBytes(8).toString("hex");
			ws.role = "peer"; ws.room = m.room; ws.peer = peer;
			r.peers.set(peer, ws);
			send(ws, { t: "joined", peer });
			send(r.host, { t: "peer", peer });
		} else if (m.t === "signal" && ws.role && m.data && typeof m.data === "object") {
			const r = rooms.get(ws.room);
			if (!r) return;
			if (ws.role === "host") { const p = r.peers.get(m.peer); if (p) send(p, { t: "signal", data: m.data }); }
			else send(r.host, { t: "signal", peer: ws.peer, data: m.data });
		}
	});
	ws.on("close", () => {
		clearTimeout(idle);
		const r = rooms.get(ws.room);
		if (!r) return;
		if (ws.role === "host" && r.host === ws) {
			for (const p of r.peers.values()) send(p, { t: "bye" });
			rooms.delete(ws.room);
			log(`host down ${ws.room.slice(0, 8)}`);
		} else if (ws.role === "peer") {
			r.peers.delete(ws.peer);
			send(r.host, { t: "gone", peer: ws.peer });
		}
	});
});

setInterval(() => {
	for (const ws of wss.clients) {
		if (!ws.alive) { ws.terminate(); continue; }
		ws.alive = false;
		ws.ping();
	}
}, PING_MS);
log(`signaling on 127.0.0.1:${PORT} for ${[...ORIGINS].join(", ")}`);

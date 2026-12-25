// A synthetic hub: each accepted connection plays the next step of the configured script. It
// refuses what the hub's own device listener refuses, so a passing client keeps those rules.
import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:tls";

const MAX_HEAD = 8192;
const MAX_BODY = 1_048_576;
const MAX_STREAM = 32768;
const sockets = new Set();
let server;
let config;
let step = 0;
let pending = Buffer.alloc(0);
const counts = { accepted: 0, rejected: 0, requests: 0, unexpected: 0 };
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function clientKey(socket) {
	try {
		const { raw } = socket.getPeerCertificate();
		return digest(new X509Certificate(raw).publicKey.export({ type: "spki", format: "der" }));
	} catch {
		return null;
	}
}
function head(bytes, end) {
	const [first, ...lines] = bytes.subarray(0, end).toString("latin1").split("\r\n");
	const headers = new Map();
	for (const line of lines) {
		const colon = line.indexOf(":");
		const name = line.slice(0, colon).toLowerCase();
		if (colon < 1 || headers.has(name)) return null;
		headers.set(name, line.slice(colon + 1).trim());
	}
	const [method, path, version, ...rest] = first.split(" ");
	const forbidden = /^(?:origin|forwarded|via|x-forwarded-.*|proxy-.*|transfer-encoding|expect)$/;
	if (rest.length > 0 || version !== "HTTP/1.1" || headers.size > 16) return null;
	if ([...headers.keys()].some((name) => forbidden.test(name))) return null;
	if (headers.get("host") !== `127.0.0.1:${server.address().port}`) return null;
	const length = headers.get("content-length");
	if (method === "GET" ? length !== undefined : !/^(?:0|[1-9][0-9]{0,6})$/.test(length ?? "0")) return null;
	return { method, path, headers, length: Number(length ?? 0) };
}
function answer(socket, { status = 200, body = "", text, headers = [], keep = false }) {
	const bytes = text === undefined ? Buffer.from(body, "base64url") : Buffer.from(text);
	const lines = [`HTTP/1.1 ${status} Synthetic`, `connection: ${keep ? "keep-alive" : "close"}`,
		"cache-control: no-store", "x-content-type-options: nosniff",
		"content-type: application/json; charset=utf-8", `content-length: ${bytes.length}`,
		...headers];
	socket.write(Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`), bytes]));
	if (!keep) socket.end();
}
function frame(opcode, payload) {
	const bytes = Buffer.from(payload);
	const size = bytes.length < 126 ? Buffer.from([bytes.length])
		: bytes.length < 65536 ? Buffer.from([126, bytes.length >> 8, bytes.length & 255])
			: Buffer.from([127, 0, 0, 0, 0, ...[24, 16, 8, 0].map((shift) => (bytes.length >> shift) & 255)]);
	return Buffer.concat([Buffer.from([0x80 | opcode]), size, bytes]);
}
function stream(socket, request, plan, rest) {
	const key = request.headers.get("sec-websocket-key") ?? "";
	if (request.path !== "/device/v1/events" ||
		request.headers.get("sec-websocket-protocol") !== "draftyak.events.v1" ||
		Buffer.from(key, "base64").length !== 16) return refuse(socket, "upgrade");
	if (plan.status) return answer(socket, plan);
	const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: draftyak.events.v1\r\n\r\n`);
	let bytes = rest;
	let asked = false;
	const read = () => {
		while (bytes.length >= 6) {
			const opcode = bytes[0] & 15;
			const short = bytes[1] & 127;
			const start = short === 126 ? 4 : 2;
			if (!(bytes[1] & 128) || short === 127) return refuse(socket, "frame");
			const size = short === 126 ? bytes.readUInt16BE(2) : short;
			if (bytes.length < start + 4 + size) return;
			const mask = bytes.subarray(start, start + 4);
			const payload = Buffer.from(bytes.subarray(start + 4, start + 4 + size).map((byte, at) => byte ^ mask[at % 4]));
			bytes = bytes.subarray(start + 4 + size);
			if (opcode === 8) { emit({ event: "stream-closed" }); return socket.end(frame(8, "")); }
			if (opcode === 9) {
				emit({ event: "ping" });
				if (!plan.mute) socket.write(frame(10, payload));
				if (plan.afterPing) for (const text of plan.afterPing) socket.write(frame(1, text));
				continue;
			}
			if (opcode === 10) continue;
			if (opcode !== 1 || asked) return refuse(socket, "second message");
			asked = true;
			emit({ event: "stream", request: payload.toString("utf8") });
			for (const text of plan.frames ?? []) socket.write(frame(plan.binary ? 2 : 1, text));
			const code = plan.code ?? 1000;
			if (plan.then === "close") socket.write(frame(8, Buffer.from([code >> 8, code & 255])));
			if (plan.then === "drop") socket.destroy();
		}
	};
	socket.removeAllListeners("data");
	socket.on("data", (chunk) => {
		if (bytes.length + chunk.length > MAX_STREAM) return socket.destroy();
		bytes = Buffer.concat([bytes, chunk]);
		read();
	});
	read();
}
function refuse(socket, reason) {
	emit({ event: "refused", reason });
	socket.destroy();
}
function serve(socket) {
	sockets.add(socket);
	socket.on("error", () => {});
	if (clientKey(socket) !== config.allowed) {
		counts.rejected++;
		emit({ event: "rejected" });
		return socket.destroy();
	}
	counts.accepted++;
	const plan = config.script[step++];
	socket.once("close", () => { sockets.delete(socket); emit({ event: "closed" }); });
	if (!plan) {
		counts.unexpected++;
		emit({ event: "unexpected" });
		return socket.destroy();
	}
	let bytes = Buffer.alloc(0);
	let request;
	socket.on("data", (chunk) => {
		if (bytes.length + chunk.length > MAX_HEAD + MAX_BODY) return refuse(socket, "size");
		bytes = Buffer.concat([bytes, chunk]);
		if (!request) {
			const end = bytes.indexOf("\r\n\r\n");
			if (end < 0) return;
			request = end > MAX_HEAD ? null : head(bytes, end);
			if (!request) return refuse(socket, "head");
			bytes = bytes.subarray(end + 4);
			if (request.headers.has("upgrade")) {
				counts.requests++;
				return stream(socket, request, plan, bytes);
			}
		}
		if (bytes.length > request.length) return refuse(socket, "extra bytes");
		if (bytes.length < request.length) return;
		counts.requests++;
		emit({ event: "request", method: request.method, path: request.path,
			type: request.headers.get("content-type") ?? null, body: bytes.toString("utf8") });
		if (plan.silent) return;
		if (plan.drop) return socket.destroy();
		if (plan.raw !== undefined) return socket.end(Buffer.from(plan.raw, "base64url"));
		if (plan.after) return setTimeout(() => answer(socket, plan), plan.after);
		answer(socket, plan);
	});
}
function line(value) {
	const command = value.toString("utf8");
	if (config) {
		if (command === "drop") { for (const socket of sockets) socket.destroy(); return; }
		if (command !== "stop") throw new Error("invalid synthetic hub command");
		for (const socket of sockets) socket.destroy();
		server.close(() => emit({ event: "stopped", ...counts }));
		process.stdin.destroy();
		return;
	}
	config = JSON.parse(command);
	server = createServer({ key: config.key, cert: config.cert, requestCert: true,
		rejectUnauthorized: false, minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
		ALPNProtocols: ["http/1.1"] }, serve);
	server.on("tlsClientError", () => {});
	server.listen(config.port ?? 0, "127.0.0.1", () => emit({ event: "ready", port: server.address().port }));
}
process.stdin.on("data", (chunk) => {
	pending = Buffer.concat([pending, chunk]);
	if (pending.length > 16_777_216) process.exit(1);
	let end = pending.indexOf(10);
	while (end >= 0) {
		const next = pending.subarray(0, end);
		pending = pending.subarray(end + 1);
		line(next);
		end = pending.indexOf(10);
	}
});

// A synthetic hub. It checks a claim and its reveal as the pairing spec asks, works out the number
// by itself and then answers this device's `status` with whatever the test last set.
import { createHash, createHmac, randomBytes, X509Certificate } from "node:crypto";
import { createServer } from "node:https";

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts.map((part) => Buffer.from(part)))).digest();
const counts = { connections: 0, claims: 0, reveals: 0 };
const open = new Set();
const used = new Set();
let config;
let device;
let status;

function facts(socket) {
	const { raw } = socket.getPeerCertificate();
	const spki = new X509Certificate(raw).publicKey.export({ type: "spki", format: "der" });
	return sha256(spki).toString("hex");
}
function answer(response, code, body) {
	response.writeHead(code, body === undefined ? {} : { "content-type": "application/json" });
	response.end(body === undefined ? undefined : JSON.stringify(body));
}
function refused(response, code) {
	answer(response, 403, { code });
}
/** Plays a step that a test planned instead of the real one. */
function planned(plan, socket, response) {
	if (plan === "accept") return false;
	if (plan === "drop") socket.destroy();
	else if (plan !== "hang") refused(response, plan);
	return true;
}
function claim(socket, body, response) {
	const wire = JSON.parse(body);
	const ekm = socket.exportKeyingMaterial(32, "EXPERIMENTAL-draftyak-pair-v1", Buffer.from(wire.pid, "base64url"));
	const point = Buffer.from(wire.signingKey, "base64url").subarray(-65);
	const proof = createHmac("sha256", Buffer.from(config.sec, "base64url"))
		.update("draftyak/pair/v1").update(ekm).update(Buffer.from(wire.transportSpkiSha256, "hex"))
		.update(point).update(Buffer.from(wire.c, "hex")).digest("hex");
	counts.claims++;
	emit({ event: "claim", name: wire.name });
	if (planned(config.claim, socket, response)) return;
	if (!config.pids.includes(wire.pid) || used.has(wire.pid)) return refused(response, "PAIR_WINDOW_CLOSED");
	if (wire.role !== "device") return refused(response, "PAIR_ROLE_MISMATCH");
	if (wire.transportSpkiSha256 !== facts(socket) || wire.proof !== proof) return refused(response, "PAIR_PROOF_INVALID");
	used.add(wire.pid);
	const nh = randomBytes(16);
	socket.claimed = { pid: wire.pid, c: wire.c, ekm, nh, key: wire.transportSpkiSha256 };
	answer(response, 200, { deviceId: config.device, epoch: config.epoch, nh: nh.toString("base64url") });
}
function reveal(socket, body, response) {
	const wire = JSON.parse(body);
	const { claimed } = socket;
	counts.reveals++;
	emit({ event: "reveal" });
	if (planned(config.reveal, socket, response)) return;
	const nd = Buffer.from(wire.nd, "base64url");
	if (wire.pid !== claimed?.pid) return refused(response, "PAIR_REVEAL_INVALID");
	if (sha256("draftyak/sas-commit/v1", nd).toString("hex") !== claimed.c) return refused(response, "PAIR_COMMITMENT_MISMATCH");
	const number = sha256("draftyak/sas/v1", claimed.ekm, nd, claimed.nh).readUInt32BE(0) % 1_000_000;
	device = claimed.key;
	emit({ event: "revealed", number: String(number).padStart(6, "0") });
	answer(response, 204);
}
function asked(socket, response) {
	if (facts(socket) !== device || status === null) return refused(response, "FORBIDDEN");
	emit({ event: "status" });
	answer(response, 200, { capabilities: [], confirmed: false, deviceId: config.device,
		epoch: config.epoch, testUpstreams: false, ...status });
}
function serve(request, response) {
	const chunks = [];
	request.on("data", (chunk) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks).toString("utf8");
		const route = `${request.method} ${request.url}`;
		if (route === "POST /pair/v1/claim") claim(request.socket, body, response);
		else if (route === "POST /pair/v1/reveal") reveal(request.socket, body, response);
		else if (route === "GET /device/v1/status") asked(request.socket, response);
		else request.socket.destroy();
	});
}
function start(value) {
	config = value;
	const server = createServer({ key: config.key, cert: config.cert, requestCert: true,
		rejectUnauthorized: false, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" }, serve);
	server.on("tlsClientError", () => {});
	server.on("secureConnection", (socket) => {
		counts.connections++;
		open.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => {
			open.delete(socket);
			emit({ event: "closed" });
		});
	});
	server.listen(0, "127.0.0.1", () => emit({ event: "ready", port: server.address().port }));
}
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	pending += chunk;
	const lines = pending.split("\n");
	pending = lines.pop();
	for (const line of lines) {
		const command = JSON.parse(line);
		if (!config) start(command);
		else if (command.count) emit({ event: "counts", ...counts });
		else ({ status } = command);
	}
});
process.stdin.on("end", () => process.exit(0));

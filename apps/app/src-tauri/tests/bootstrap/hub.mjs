// A hub for the tests of the first pairing: the claim, reveal and status routes of its device
// listener, with the checks and the memory of the real one. Every command gets one line back.
import { createHash, createHmac, hkdfSync, randomBytes, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import { createInterface } from "node:readline";

const sockets = new Set();
// Each device by the hash of its certificate's key. Like the real hub's store, it survives a restart.
const devices = new Map();
const seen = { claims: 0, reveals: 0, statuses: 0 };
let owned = false;
let window;
// What goes wrong until a command says otherwise.
let faults = [];
let heldAnswer;

const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const base64 = (text) => Buffer.from(text, "base64url");

function sha256(...parts) {
	const hash = createHash("sha256");
	for (const part of parts) hash.update(part);
	return hash.digest("hex");
}

// What every start frame does: a window from its secret, which nobody has claimed yet. Once the hub
// has an owner, it stays closed.
function open(secret) {
	const [pid, sec] = ["pid", "sec"].map((name) => {
		const label = `draftyak/pair/v1/sidecar-${name}`;
		return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "hex"), "", label, 16));
	});
	window = { pid, sec, open: !owned, failures: 0, held: undefined };
}

function claim(socket, client, body) {
	seen.claims++;
	if (!window.open || body.pid !== window.pid.toString("base64url")) return "PAIR_WINDOW_CLOSED";
	const proof = createHmac("sha256", window.sec)
		.update("draftyak/pair/v1")
		.update(socket.exportKeyingMaterial(32, "EXPERIMENTAL-draftyak-pair-v1", window.pid))
		.update(Buffer.from(client, "hex"))
		.update(base64(body.signingKey).subarray(-65))
		.update(Buffer.from(body.c, "hex"))
		.digest("hex");
	if (body.transportSpkiSha256 !== client || body.proof !== proof) {
		window.failures++;
		window.open = window.failures < 3;
		return "PAIR_PROOF_INVALID";
	}
	window.open = false;
	const deviceId = `01JAZ3W3B6Q8M2V0G5T9K4X7R${seen.claims % 10}`;
	window.held = { socket, client, body, device: { deviceId, epoch: 3 } };
	return { ...window.held.device, nh: randomBytes(16).toString("base64url") };
}

function reveal(socket, body) {
	seen.reveals++;
	const { held } = window;
	window.held = undefined;
	if (held?.socket !== socket || held.body.pid !== body.pid) return "PAIR_WINDOW_CLOSED";
	if (sha256("draftyak/sas-commit/v1", base64(body.nd)) !== held.body.c)
		return "PAIR_COMMITMENT_MISMATCH";
	devices.set(held.client, held.device);
	return undefined;
}

function handle({ method, socket, url }, response, body) {
	const certificate = new X509Certificate(socket.getPeerCertificate().raw);
	const client = sha256(certificate.publicKey.export({ type: "spki", format: "der" }));
	const answer = (status, value) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(value && JSON.stringify(value));
	};
	const outcome = (result, status) =>
		typeof result === "string" ? answer(403, { code: result }) : answer(status, result);
	const fault = (name) => faults.includes(name);

	if (method === "POST" && url === "/pair/v1/claim") {
		const result = claim(socket, client, body);
		return fault("claim answer lost") ? socket.destroy() : outcome(result, 200);
	}
	if (method === "POST" && url === "/pair/v1/reveal") {
		if (fault("reveal lost")) return socket.destroy();
		const result = reveal(socket, body);
		if (fault("reveal answer lost")) return socket.destroy();
		heldAnswer = () => outcome(result, 204);
		return fault("reveal answer held") ? undefined : heldAnswer();
	}
	if (method !== "GET" || url !== "/device/v1/status") return answer(404, { code: "NOT_FOUND" });
	seen.statuses++;
	response.setHeader("connection", "close");
	if (fault("status down")) return answer(503, { code: "UNAVAILABLE" });
	const device = devices.get(client);
	if (!device) return answer(403, { code: "FORBIDDEN" });
	return answer(200, { ...device, confirmed: false, capabilities: [], testUpstreams: false });
}

function start({ cert, key, secret }) {
	open(secret);
	const versions = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" };
	const asks = { requestCert: true, rejectUnauthorized: false };
	const server = createServer({ cert, key, ...versions, ...asks }, (request, response) => {
		const chunks = [];
		request.on("data", (chunk) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			handle(request, response, text === "" ? undefined : JSON.parse(text));
		});
	});
	server.on("tlsClientError", (_error, socket) => socket.destroy());
	server.on("secureConnection", (socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => {
			sockets.delete(socket);
			// The end of its connection discards a claim that was never revealed.
			if (window.held?.socket === socket) window.held = undefined;
		});
	});
	server.listen(0, "127.0.0.1", () => say({ port: server.address().port }));
}

const commands = {
	start,
	restart({ secret }) {
		for (const socket of sockets) socket.destroy();
		open(secret);
		say({});
	},
	own() {
		owned = true;
		window.open = false;
		say({});
	},
	// As after its five minutes.
	close() {
		window.open = false;
		say({});
	},
	faults({ names }) {
		faults = names;
		say({});
	},
	answer() {
		heldAnswer();
		say({});
	},
	seen() {
		say({ ...seen, devices: [...devices.values()].map(({ deviceId }) => deviceId) });
	},
};
createInterface({ input: process.stdin })
	.on("line", (line) => {
		const command = JSON.parse(line);
		commands[command.do](command);
	})
	.on("close", () => process.exit());

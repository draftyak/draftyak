// A hub for the supervision tests. It reads the app's frames with the hub's own reader and does
// what the plan in its data folder says for this run.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import inspector from "node:inspector";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

const data = process.env.DRAFTYAK_DATA_DIR;
const journal = path.join(data, "journal.txt");
const plan = JSON.parse(readFileSync(path.join(data, "plan.json"), "utf8"));
const { receiveSidecarInput } = await import(pathToFileURL(plan.reader).href);

const note = (entry) => appendFileSync(journal, `${JSON.stringify(entry)}\n`);
// As the hub does while it opens its store: no timer, no read and no exit in the meantime.
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function earlierRuns() {
	try {
		return readFileSync(journal, "utf8").split('"started"').length - 1;
	} catch {
		return 0;
	}
}
const [run, ...extras] = plan.runs[Math.min(earlierRuns(), plan.runs.length - 1)].split("+");

function send(text, length = Buffer.byteLength(text)) {
	const head = Buffer.alloc(4);
	head.writeUInt32BE(length);
	const frame = Buffer.concat([head, Buffer.from(text)]);
	return new Promise((resolve) => process.stdout.write(frame, resolve));
}

const say = (code) => new Promise((resolve) => process.stderr.write(`hub: ${code}\n`, resolve));

async function fail(code) {
	await say(code);
	process.exit(1);
}

function der(tag, ...parts) {
	const body = Buffer.concat(parts);
	const { length } = body;
	const size = length < 128 ? [length] : [0x82, length >> 8, length & 0xff];
	return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

function identity() {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const spki = publicKey.export({ type: "spki", format: "der" });
	const algorithm = der(0x30, Buffer.from("06082a8648ce3d040302", "hex"));
	const commonName = [Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("DYTEST"))];
	const name = der(0x30, der(0x31, der(0x30, ...commonName)));
	const dates = ["200101000000Z", "490101000000Z"].map((date) => der(0x17, Buffer.from(date)));
	const serial = Buffer.from("a003020102020101", "hex");
	const body = der(0x30, serial, algorithm, name, der(0x30, ...dates), name, spki);
	const signature = der(0x03, Buffer.from([0]), sign("sha256", body, privateKey));
	const base64 = der(0x30, body, algorithm, signature).toString("base64");
	const lines = base64.match(/.{1,64}/g).join("\n");
	return {
		hid: createHash("sha256").update(spki).digest("hex"),
		key: privateKey.export({ type: "pkcs8", format: "pem" }),
		cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
	};
}

// Like the hub's own listener: TLS 1.3 only, and it asks for a client certificate.
async function listen({ key, cert }) {
	const versions = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" };
	const asks = { requestCert: true, rejectUnauthorized: false };
	const server = tls.createServer({ key, cert, ...versions, ...asks });
	server.on("tlsClientError", (_error, socket) => socket.destroy());
	await once(server.listen(0, "127.0.0.1"), "listening");
	return server.address().port;
}

// A port that nothing listens on.
async function unusedPort() {
	const server = net.createServer();
	await once(server.listen(0, "127.0.0.1"), "listening");
	const { port } = server.address();
	server.close();
	await once(server, "close");
	return port;
}

// Both connections last as long as their processes, which is how a test sees them end.
async function startCompanion() {
	const socket = net.connect(plan.meeting, "127.0.0.1");
	socket.on("error", () => {});
	await once(socket, "connect");
	const script = `const socket = require("node:net").connect(${plan.meeting}, "127.0.0.1");
		socket.on("error", () => {}).on("connect", () => process.stdout.write("connected"));`;
	const child = spawn(process.execPath, ["-e", script], {
		// On Windows not even a detached process leaves the hub's job.
		detached: process.platform === "win32",
		stdio: ["ignore", "pipe", "ignore"],
	});
	await once(child.stdout, "data");
}

const input = receiveSidecarInput(process.stdin);
await input.initialReady;
const { masterKey, bootstrapSecret } = input.takeInitial();
note({
	event: "started",
	arguments: process.argv.slice(2),
	flags: process.execArgv,
	inspector: inspector.url() ?? null,
	variables: Object.keys(process.env).sort(),
	folder: process.cwd(),
	key: masterKey.derive("ext/dytest").toString("hex"),
	secret: bootstrapSecret.toString("hex"),
});

if (extras.includes("child")) await startCompanion();
const opening = '{"opening":true}';
if (run !== "never-opens" && run !== "no-opening") await send(opening);
if (run === "opening-twice") await send(opening);
if (run === "refuse-key") await fail("DYTEST_KEY_REFUSED");
if (run === "refuse-code") await fail("RECOVERY_CODE_REFUSED");
if (run === "opens-slowly" || extras.includes("slow")) block(plan.opensFor);
if (run === "opens-forever") block();
if (run === "refuse-store") await fail("STORE_UNAVAILABLE");
if (run === "partial-frame") {
	await send('{"ready":tr', 60);
	process.exit(0);
}
if (run === "oversized-frame") await send("", 4097);
if (run === "console-line")
	await new Promise((resolve) => process.stdout.write("hello\n", resolve));
if (run !== "never-opens") {
	// A test that plays the hub's own listener names it in the plan.
	const { hid, ...tlsIdentity } = plan.peer ?? identity();
	const hubId = `DYK-${hid.slice(0, 16).toUpperCase().match(/.{4}/g).join("-")}`;
	const own = () => (run === "deaf" ? unusedPort() : listen(tlsIdentity));
	const l2Port = plan.peer?.port ?? (await own());
	const ready = JSON.stringify({ ready: true, l2Port, hubId, hid });
	if (extras.includes("remark")) await say("RECOVERY_CODE_IGNORED");
	note({ event: "ready", hid });
	await send(ready);
	if (extras.includes("awake")) await send('{"keepAwake":1800000000000}');
	if (run === "ready-twice") await send(ready);
	if (run === "opening-late") await send(opening);
}
if (run === "crash") setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);
if (run === "hang") block();

for (;;) {
	const control = await input.nextControl();
	note({ event: control.reason ?? control.kind });
	if (control.kind === "resumed") continue;
	if (run === "ignore-stop") {
		setInterval(() => {}, 1000);
		break;
	}
	if (run === "unclean-stop") await fail("DYTEST_UNCLEAN");
	await new Promise((resolve) => setTimeout(resolve, 100));
	note({ event: "drained" });
	process.exit(0);
}

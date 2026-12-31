import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

export interface FakeHubOptions {
	/** What it answers. Without an answer it closes the connection once it has read the request. */
	readonly answer?: (
		command: string,
		input: Readonly<Record<string, string>>,
	) => object | undefined;
	/** Says nothing from here on, but keeps the connection open. */
	readonly silent?: "hello" | "answer";
	/** The hello it sends for the client's fresh value; the right one by default. */
	readonly hello?: (theirs: Buffer, right: Buffer) => Buffer | undefined;
	/** The answer's frame as it goes out. */
	readonly reply?: (right: Buffer) => Buffer;
}
export interface FakeHub {
	/** The data folder to name with --data-dir. */
	readonly folder: string;
	readonly run: string;
	readonly secret: Buffer;
	readonly requests: { readonly command: string; readonly input: Record<string, string> }[];
	/** All bytes that arrived, however far the client went. */
	readonly received: () => number;
	/** Stops listening; the key file stays as after a crash. */
	stop(): Promise<void>;
	close(): Promise<void>;
}

export function frame(...parts: readonly Buffer[]): Buffer {
	const payload = Buffer.concat(parts);
	const header = Buffer.alloc(4);
	header.writeUInt32BE(payload.length);
	return Buffer.concat([header, payload]);
}

/** Speaks the hub's side of the control channel; the hub's own tests run the real one. */
export async function fakeHub(options: FakeHubOptions = {}): Promise<FakeHub> {
	const folder = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-cli-hub-")));
	const run = path.join(folder, "run");
	mkdirSync(run, { mode: 0o700 });
	const name = randomBytes(16);
	const secret = randomBytes(32);
	const place =
		process.platform === "win32"
			? `\\\\.\\pipe\\draftyak-${name.toString("hex")}`
			: path.join(run, "control");
	const requests: { command: string; input: Record<string, string> }[] = [];
	const sockets = new Set<Socket>();
	let received = 0;
	const prove = (side: string, ...texts: readonly Buffer[]): Buffer => {
		const proof = createHmac("sha256", secret).update(`draftyak/hub-control/v1/${side}\n`);
		for (const text of texts) proof.update(text);
		return proof.digest();
	};
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {}).once("close", () => sockets.delete(socket));
		const mine = randomBytes(32);
		let held = Buffer.alloc(0);
		let theirs: Buffer | undefined;
		socket.on("data", (chunk: Buffer) => {
			received += chunk.length;
			// Erased like the client's own, so that a test can tell whose buffers still hold a PIN.
			const all = Buffer.concat([held, chunk]);
			held.fill(0);
			held = all;
			if (held.length < 4 || held.length < 4 + held.readUInt32BE()) return;
			const payload = held.subarray(4, 4 + held.readUInt32BE());
			held = held.subarray(4 + payload.length);
			if (!theirs) {
				theirs = payload;
				if (options.silent === "hello") return;
				const right = Buffer.concat([mine, prove("hub", theirs, mine)]);
				const hello = options.hello ? options.hello(theirs, right) : right;
				if (hello) socket.write(frame(hello));
				else socket.end();
				return;
			}
			const text = payload.subarray(32);
			if (!payload.subarray(0, 32).equals(prove("request", theirs, mine, text)))
				throw new Error("DYTEST the request is not proven");
			const { v, command, input, ...rest } = JSON.parse(text.toString("utf8"));
			payload.fill(0);
			if (v !== 1 || Object.keys(rest).length > 0) throw new Error("DYTEST the request is wrong");
			requests.push({ command, input });
			if (options.silent === "answer") return;
			const said = options.answer?.(command, input);
			if (!said) return void socket.end();
			const answer = Buffer.from(JSON.stringify(said));
			const right = frame(prove("answer", theirs, mine, answer), answer);
			socket.end(options.reply ? options.reply(right) : right);
		});
	});
	await new Promise<void>((resolve) => server.listen(place, resolve));
	writeFileSync(
		path.join(run, "control.key"),
		Buffer.concat([Buffer.from("DYC\x01"), name, secret]),
		{
			mode: 0o600,
		},
	);
	const stop = async (): Promise<void> => {
		if (!server.listening) return;
		const ended = new Promise<void>((resolve) => server.close(() => resolve()));
		for (const socket of sockets) socket.destroy();
		await ended;
	};
	return {
		folder,
		run,
		secret,
		requests,
		received: () => received,
		stop,
		async close() {
			await stop();
			if (path.dirname(folder) !== realpathSync.native(os.tmpdir()))
				throw new Error("DYTEST cleanup scope refused");
			rmSync(folder, { recursive: true, force: true });
		},
	};
}

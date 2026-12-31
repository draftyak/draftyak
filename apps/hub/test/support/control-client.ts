import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import path from "node:path";

const HEAD = 4;
const NAME = 16;

/** The key file of a running channel, taken apart as a client does. */
export function controlKey(runPath: string): { place: string; secret: Buffer } {
	const key = readFileSync(path.join(runPath, "control.key"));
	const name = key.subarray(HEAD, HEAD + NAME).toString("hex");
	return {
		place:
			process.platform === "win32"
				? `\\\\.\\pipe\\draftyak-${name}`
				: path.join(runPath, "control"),
		secret: key.subarray(HEAD + NAME),
	};
}

export function framed(payload: Uint8Array, length: number = payload.length): Buffer {
	const header = Buffer.alloc(4);
	header.writeUInt32BE(length);
	return Buffer.concat([header, payload]);
}

/** A client made of single steps, so that a test can get any one of them wrong. */
export class ControlTestClient {
	readonly socket: Socket;
	readonly closed: Promise<void>;
	readonly #secret: Buffer;
	#held: Buffer = Buffer.alloc(0);
	#fresh: Buffer = Buffer.alloc(0);
	private constructor(socket: Socket, secret: Buffer) {
		this.socket = socket;
		this.#secret = secret;
		socket.on("error", () => {});
		socket.on("data", (chunk: Buffer) => {
			this.#held = Buffer.concat([this.#held, chunk]);
		});
		this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
	}
	static async connect(runPath: string): Promise<ControlTestClient> {
		const { place, secret } = controlKey(runPath);
		const client = new ControlTestClient(connect(place), secret);
		await once(client.socket, "connect");
		return client;
	}
	/** The next frame, or undefined once the hub has closed the connection. */
	async frame(): Promise<Buffer | undefined> {
		for (;;) {
			const length = this.#held.length >= 4 ? this.#held.readUInt32BE() : undefined;
			if (length !== undefined && this.#held.length >= 4 + length) {
				const payload = this.#held.subarray(4, 4 + length);
				this.#held = this.#held.subarray(4 + length);
				return payload;
			}
			if (this.socket.destroyed) return undefined;
			await Promise.race([once(this.socket, "data").catch(() => undefined), this.closed]);
		}
	}
	prove(side: "hub" | "request" | "answer", text: Uint8Array = Buffer.alloc(0)): Buffer {
		return createHmac("sha256", this.#secret)
			.update(`draftyak/hub-control/v1/${side}\n`)
			.update(this.#fresh)
			.update(text)
			.digest();
	}
	/** Sends a fresh value and returns whether the hub proved itself with it. */
	async greet(mine: Buffer = randomBytes(32)): Promise<boolean> {
		this.socket.write(framed(mine));
		const hello = await this.frame();
		if (!hello) return false;
		this.#fresh = Buffer.concat([mine, hello.subarray(0, 32)]);
		return hello.subarray(32).equals(this.prove("hub"));
	}
	request(text: string): Buffer {
		const bytes = Buffer.from(text);
		return framed(Buffer.concat([this.prove("request", bytes), bytes]));
	}
	/** The proven answer, or undefined when the hub closed the connection instead. */
	async answer(): Promise<unknown> {
		const reply = await this.frame();
		if (!reply) return undefined;
		const text = reply.subarray(32);
		if (!reply.subarray(0, 32).equals(this.prove("answer", text)))
			throw new Error("DYTEST the answer is not proven");
		return JSON.parse(text.toString("utf8"));
	}
}

/** One whole request, whatever its text says. */
export async function askControl(runPath: string, text: string): Promise<unknown> {
	const client = await ControlTestClient.connect(runPath);
	try {
		if (!(await client.greet())) throw new Error("DYTEST the hub did not prove itself");
		client.socket.write(client.request(text));
		return await client.answer();
	} finally {
		client.socket.destroy();
	}
}

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { record } from "../records.ts";

/** Why nothing was done: a fixed code from the hub or from here, never what was typed. */
export class ControlFailure extends Error {
	readonly code: string;
	constructor(code: string) {
		super("Control request failed.");
		this.code = code;
	}
}

export type HubInput = Readonly<Record<string, string | Buffer>>;

const FRAME_BYTES = 16_384;
const NONCE_BYTES = 32;
const PROOF_BYTES = 32;
const KEY_HEAD = Buffer.from("DYC\x01", "latin1");
const NAME_BYTES = 16;
const KEY_BYTES = KEY_HEAD.length + NAME_BYTES + 32;
// Longer than the hub may take for one request.
const PATIENCE_MS = 20_000;

/** The system's reason in our own words; `missing` says what a place that isn't there means. */
function failureOf(error: unknown, missing: string, otherwise: string): ControlFailure {
	if (error instanceof ControlFailure) return error;
	switch ((error as NodeJS.ErrnoException).code) {
		case "ENOENT":
		case "ENOTDIR":
		case "ECONNREFUSED":
			return new ControlFailure(missing);
		case "EACCES":
		case "EPERM":
			return new ControlFailure("ACCESS_REFUSED");
		default:
			return new ControlFailure(otherwise);
	}
}

/** Elsewhere than on Windows, only this account may own the place or open it. */
function assertPrivate(stat: Stats): void {
	if (process.platform === "win32") return;
	if (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0)
		throw new ControlFailure("DATA_DIR_NOT_PRIVATE");
}

function readKey(run: string): Buffer {
	let file: number;
	try {
		const folder = lstatSync(run);
		if (!folder.isDirectory()) throw new ControlFailure("DATA_DIR_NOT_PRIVATE");
		assertPrivate(folder);
		file = openSync(path.join(run, "control.key"), constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		throw failureOf(error, "HUB_NOT_FOUND", "HUB_UNVERIFIED");
	}
	try {
		const stat = fstatSync(file);
		assertPrivate(stat);
		const key = Buffer.alloc(KEY_BYTES);
		if (
			!stat.isFile() ||
			stat.size !== KEY_BYTES ||
			readSync(file, key, 0, KEY_BYTES, 0) !== KEY_BYTES ||
			!key.subarray(0, KEY_HEAD.length).equals(KEY_HEAD)
		)
			throw new ControlFailure("HUB_UNVERIFIED");
		return key;
	} finally {
		closeSync(file);
	}
}

function frame(...parts: readonly Buffer[]): Buffer {
	const header = Buffer.alloc(4);
	header.writeUInt32BE(parts.reduce((sum, part) => sum + part.length, 0));
	return Buffer.concat([header, ...parts]);
}

/** Typed answers go in as bytes, so that no string ever holds them; the terminal admits no quotes. */
function encode(command: string, input: HubInput): Buffer {
	const parts: Buffer[] = [];
	const add = (text: string): void => void parts.push(Buffer.from(text));
	add(`{"v":1,"command":${JSON.stringify(command)},"input":{`);
	Object.entries(input).forEach(([name, value], index) => {
		add(`${index === 0 ? "" : ","}${JSON.stringify(name)}:`);
		if (typeof value === "string") add(JSON.stringify(value));
		else {
			add('"');
			parts.push(value);
			add('"');
		}
	});
	add("}}");
	return Buffer.concat(parts);
}

class Incoming {
	readonly #chunks: AsyncIterator<Buffer>;
	#held: Buffer = Buffer.alloc(0);
	constructor(chunks: AsyncIterator<Buffer>) {
		this.#chunks = chunks;
	}
	async #take(count: number): Promise<Buffer> {
		while (this.#held.length < count) {
			const next = await this.#chunks.next();
			if (next.done) throw new Error("Control connection cut");
			this.#held = Buffer.concat([this.#held, next.value]);
		}
		const taken = this.#held.subarray(0, count);
		this.#held = this.#held.subarray(count);
		return taken;
	}
	async frame(least: number, most: number): Promise<Buffer> {
		const length = (await this.#take(4)).readUInt32BE();
		if (length < least || length > most) throw new Error("Control frame refused");
		return this.#take(length);
	}
}

function result(text: Buffer): Readonly<Record<string, unknown>> {
	const value = JSON.parse(text.toString("utf8")) as { ok?: unknown };
	const { v, ok, code, result } = record(value, ["v", "ok", value.ok === true ? "result" : "code"]);
	if (v !== 1) throw new Error("Control answer refused");
	if (ok === true) return Object.freeze({ ...(result as object) });
	if (ok !== false || typeof code !== "string") throw new Error("Control answer refused");
	throw new ControlFailure(code);
}

/**
 * Asks the hub that runs for this data folder. The hub has to prove that it knows the secret of its
 * owner-only key file before the request leaves this process. The caller erases typed answers.
 */
export async function requestHub(
	folder: string,
	command: string,
	input: HubInput = {},
): Promise<Readonly<Record<string, unknown>>> {
	let run: string;
	try {
		run = path.join(realpathSync.native(folder), "run");
	} catch (error) {
		throw failureOf(error, "DATA_DIR_INVALID", "DATA_DIR_INVALID");
	}
	const key = readKey(run);
	const secret = key.subarray(KEY_HEAD.length + NAME_BYTES);
	const name = key.subarray(KEY_HEAD.length, KEY_HEAD.length + NAME_BYTES).toString("hex");
	const prove = (side: "hub" | "request" | "answer", ...texts: readonly Buffer[]): Buffer => {
		const proof = createHmac("sha256", secret).update(`draftyak/hub-control/v1/${side}\n`);
		for (const text of texts) proof.update(text);
		return proof.digest();
	};
	const socket = connect(
		process.platform === "win32" ? `\\\\.\\pipe\\draftyak-${name}` : path.join(run, "control"),
	);
	let reached: "HUB_BUSY" | "HUB_NO_ANSWER" = "HUB_BUSY";
	// Reading reports every failure; one after that changes nothing any more.
	socket.on("error", () => {});
	socket.setTimeout(PATIENCE_MS, () => void socket.destroy());
	const incoming = new Incoming(socket[Symbol.asyncIterator]());
	try {
		const mine = randomBytes(NONCE_BYTES);
		socket.write(frame(mine));
		const hello = await incoming.frame(NONCE_BYTES + PROOF_BYTES, NONCE_BYTES + PROOF_BYTES);
		const theirs = hello.subarray(0, NONCE_BYTES);
		if (!timingSafeEqual(hello.subarray(NONCE_BYTES), prove("hub", mine, theirs)))
			throw new ControlFailure("HUB_UNVERIFIED");
		const text = encode(command, input);
		const request = frame(prove("request", mine, theirs, text), text);
		text.fill(0);
		reached = "HUB_NO_ANSWER";
		socket.write(request, () => void request.fill(0));
		const reply = await incoming.frame(PROOF_BYTES + 1, FRAME_BYTES);
		const answer = reply.subarray(PROOF_BYTES);
		if (!timingSafeEqual(reply.subarray(0, PROOF_BYTES), prove("answer", mine, theirs, answer)))
			throw new Error("Control answer refused");
		return result(answer);
	} catch (error) {
		throw failureOf(error, "HUB_NOT_FOUND", reached);
	} finally {
		socket.destroy();
		key.fill(0);
	}
}

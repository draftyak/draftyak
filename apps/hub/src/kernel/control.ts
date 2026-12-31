import { createHmac, randomBytes, randomFillSync, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync, readFileSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import path from "node:path";
import { parseStrict } from "@draftyak/protocol/jcs";
import { type TimerClock, withDeadline } from "./clock.ts";
import { ownerOnly } from "./data-directory.ts";

/** A frame is a 4-byte big-endian length and at most this many bytes. */
export const CONTROL_FRAME_BYTES = 16_384;
/** Connections open at once: one is served and the others wait. Any more are closed at once. */
export const CONTROL_CONNECTIONS = 8;
/** For each thing the other side has to send or to read. */
export const CONTROL_STEP_MS = 2_000;
/** For the hub's own work on one request. */
export const CONTROL_WORK_MS = 15_000;
/** The pause after a wrong proof doubles with each one in a row, up to the longest. */
export const CONTROL_PAUSE_MS = 250;
export const CONTROL_LONGEST_PAUSE_MS = 8_000;

export type ControlChannelErrorCode =
	| "CONTROL_OPTIONS"
	| "CONTROL_FOLDER"
	| "CONTROL_PATH_TOO_LONG"
	| "CONTROL_PLACE_TAKEN"
	| "CONTROL_UNAVAILABLE";

/** Fixed and content-free: no path or cause is carried. */
export class ControlChannelError extends Error {
	override name = "ControlChannelError";
	readonly code: ControlChannelErrorCode;
	constructor(code: ControlChannelErrorCode) {
		super(code);
		this.code = code;
	}
}

export interface ControlChannel {
	/** Takes no more connections, lets a running request finish and resolves when all have ended. */
	close(): Promise<void>;
}
export interface ControlChannelOptions {
	/** The owner-only folder that holds the single-hub lock. */
	readonly runPath: string;
	readonly clock: TimerClock;
	/** Gets the parsed request of a proven client; undefined when it isn't strict JSON. */
	readonly answer: (request: unknown) => Promise<object>;
}

const posix = process.platform !== "win32";
// The shortest limit of the three systems: 104 bytes on macOS, with the closing zero.
const SOCKET_PATH_BYTES = 103;
const NONCE_BYTES = 32;
const PROOF_BYTES = 32;
const KEY_HEAD = Buffer.from("DYC\x01", "latin1");
const NAME_BYTES = 16;
const SECRET_BYTES = 32;
const ignore = (): void => {};
/** The pipe that a key file names on Windows. */
const pipeOf = (key: Buffer): string =>
	`\\\\.\\pipe\\draftyak-${key.subarray(KEY_HEAD.length, KEY_HEAD.length + NAME_BYTES).toString("hex")}`;

/** The answer to a refused request: the code is all it says. */
export function controlRefusal(code: string): object {
	return { v: 1, ok: false, code };
}

function frame(...parts: readonly Uint8Array[]): Buffer {
	const length = parts.reduce((sum, part) => sum + part.length, 0);
	const bytes = Buffer.alloc(4 + length);
	bytes.writeUInt32BE(length);
	let at = 4;
	for (const part of parts) {
		bytes.set(part, at);
		at += part.length;
	}
	return bytes;
}

/** Reads one connection only as far as asked and erases what the socket handed over. */
class FrameReader {
	readonly #socket: Socket;
	readonly #chunks: AsyncIterator<Buffer>;
	#chunk: Buffer = Buffer.alloc(0);
	constructor(socket: Socket) {
		this.#socket = socket;
		this.#chunks = socket[Symbol.asyncIterator]();
	}
	async #fill(target: Buffer): Promise<void> {
		for (let used = 0; used < target.length; ) {
			if (this.#chunk.length === 0) {
				const next = await this.#chunks.next();
				if (next.done) throw new Error("Control connection cut");
				this.#chunk = next.value;
			}
			const count = Math.min(target.length - used, this.#chunk.length);
			this.#chunk.copy(target, used, 0, count);
			this.#chunk.fill(0, 0, count);
			this.#chunk = this.#chunk.subarray(count);
			used += count;
		}
	}
	/** The caller erases the frame. */
	async next(least: number, most: number): Promise<Buffer> {
		const header = Buffer.alloc(4);
		await this.#fill(header);
		const length = header.readUInt32BE();
		if (length < least || length > most) throw new Error("Control frame refused");
		const payload = Buffer.alloc(length);
		try {
			await this.#fill(payload);
			return payload;
		} catch (error) {
			payload.fill(0);
			throw error;
		}
	}
	get drained(): boolean {
		return this.#chunk.length === 0 && this.#socket.readableLength === 0;
	}
	erase(): void {
		this.#chunk.fill(0);
	}
}

/** False unless the system says that nobody listens there. */
async function isSilent(listener: string, clock: TimerClock): Promise<boolean> {
	const probe = connect(listener);
	const silent = await withDeadline(
		clock,
		CONTROL_STEP_MS,
		() =>
			new Promise<boolean>((resolve) => {
				probe.once("connect", () => resolve(false));
				probe.once("error", (error: NodeJS.ErrnoException) =>
					resolve(error.code === (posix ? "ECONNREFUSED" : "ENOENT")),
				);
			}),
	);
	probe.destroy();
	return silent.ok && silent.value;
}

/** What a dead hub left behind makes room; a link, another kind or another owner's never does. */
async function makeRoom(place: string, kind: "file" | "socket", clock: TimerClock): Promise<void> {
	const stat = lstatSync(place, { throwIfNoEntry: false });
	if (!stat) return;
	const expected = kind === "file" ? stat.isFile() : stat.isSocket();
	if (!expected || (posix && stat.uid !== process.geteuid?.()))
		throw new ControlChannelError("CONTROL_PLACE_TAKEN");
	// On Windows only the key file tells where a channel that is still open listens.
	const listener = kind === "socket" ? place : posix ? undefined : pipeOf(readFileSync(place));
	if (listener !== undefined && !(await isSilent(listener, clock)))
		throw new ControlChannelError("CONTROL_PLACE_TAKEN");
	unlinkSync(place);
}

function assertPrivate(place: string, expected: (stat: Stats) => boolean): void {
	const stat = lstatSync(place);
	if (!expected(stat)) throw new ControlChannelError("CONTROL_FOLDER");
}

/**
 * Listens on a named pipe on Windows and on a socket in the owner-only folder elsewhere, and opens no
 * network listener. A key file that only the owner can read holds a new secret for this one opening,
 * and both sides prove with fresh values that they know it before a request counts. So neither
 * another account that opens the pipe, which Windows also offers through file sharing, nor a
 * stranger's pipe under the same name gets anything.
 *
 * Client: 32 fresh bytes. Hub: 32 fresh bytes and its proof. Client: its proof and the request.
 * Hub: its proof and the answer. Each proof covers both fresh values and the text it comes with.
 */
export async function openControlChannel(options: ControlChannelOptions): Promise<ControlChannel> {
	const { runPath, clock, answer } = options;
	const key = Buffer.alloc(KEY_HEAD.length + NAME_BYTES + SECRET_BYTES);
	KEY_HEAD.copy(key);
	randomFillSync(key, KEY_HEAD.length);
	const secret = key.subarray(KEY_HEAD.length + NAME_BYTES);
	const keyFile = path.join(runPath, "control.key");
	const place = posix ? path.join(runPath, "control") : pipeOf(key);
	const stopping = new AbortController();
	/** In the order of their arrival; the first is being served. */
	const open = new Set<Socket>();
	const server = createServer({ pauseOnConnect: true });
	server.maxConnections = CONTROL_CONNECTIONS;
	let serving: Promise<void> | undefined;
	let wrong = 0;
	let keyWritten = false;
	let closing: Promise<void> | undefined;

	const prove = (side: "hub" | "request" | "answer", fresh: Buffer, text?: Buffer): Buffer => {
		const proof = createHmac("sha256", secret).update(`draftyak/hub-control/v1/${side}\n`);
		proof.update(fresh);
		if (text) proof.update(text);
		return proof.digest();
	};
	async function step<T>(work: () => Promise<T>): Promise<T> {
		const outcome = await withDeadline(clock, CONTROL_STEP_MS, work, stopping.signal);
		if (!outcome.ok) throw new Error("Control step ended");
		return outcome.value;
	}
	async function decide(request: unknown): Promise<object> {
		const outcome = await withDeadline(clock, CONTROL_WORK_MS, () => answer(request));
		if (outcome.ok) return outcome.value;
		return controlRefusal(outcome.reason === "timeout" ? "TIMED_OUT" : "UNAVAILABLE");
	}
	async function serve(socket: Socket): Promise<void> {
		const reader = new FrameReader(socket);
		let request: Buffer | undefined;
		try {
			const mine = randomBytes(NONCE_BYTES);
			const theirs = await step(() => reader.next(NONCE_BYTES, NONCE_BYTES));
			const fresh = Buffer.concat([theirs, mine]);
			socket.write(frame(mine, prove("hub", fresh)));
			request = await step(() => reader.next(PROOF_BYTES + 1, CONTROL_FRAME_BYTES));
			const text = request.subarray(PROOF_BYTES);
			if (!timingSafeEqual(request.subarray(0, PROOF_BYTES), prove("request", fresh, text))) {
				socket.destroy();
				const pause = Math.min(CONTROL_LONGEST_PAUSE_MS, CONTROL_PAUSE_MS * 2 ** wrong++);
				await clock.after(pause, stopping.signal);
				return;
			}
			wrong = 0;
			// One request and nothing after it.
			if (!reader.drained || stopping.signal.aborted) return;
			let parsed: unknown;
			try {
				parsed = parseStrict(text);
			} catch {
				// Refused by the one that answers.
			}
			request.fill(0);
			const reply = Buffer.from(JSON.stringify(await decide(parsed)));
			socket.end(frame(prove("answer", fresh, reply), reply));
			// Destroying the socket at once could take the answer with it.
			if (!socket.closed) await withDeadline(clock, CONTROL_STEP_MS, () => once(socket, "close"));
		} finally {
			request?.fill(0);
			reader.erase();
			socket.destroy();
		}
	}
	async function serveAll(): Promise<void> {
		for (const socket of open) {
			await serve(socket).catch(ignore);
			open.delete(socket);
		}
		serving = undefined;
	}
	async function shut(): Promise<void> {
		stopping.abort();
		try {
			if (keyWritten) {
				const stored = readFileSync(keyFile);
				// Another channel may have put its own there since.
				if (stored.equals(key)) unlinkSync(keyFile);
				stored.fill(0);
			}
		} catch {
			// The next start replaces it, and its secret ends with this channel.
		}
		const ended = new Promise<void>((resolve) => server.close(() => resolve()));
		await serving;
		await ended;
		key.fill(0);
	}

	server.on("connection", (socket) => {
		socket.on("error", ignore);
		if (stopping.signal.aborted) return void socket.destroy();
		open.add(socket);
		socket.once("close", () => open.delete(socket));
		serving ??= serveAll();
	});
	try {
		const euid = process.geteuid?.();
		assertPrivate(runPath, (stat) => stat.isDirectory() && (!posix || ownerOnly(stat, euid, true)));
		if (posix) {
			if (Buffer.byteLength(place) > SOCKET_PATH_BYTES)
				throw new ControlChannelError("CONTROL_PATH_TOO_LONG");
			// Before the key, so that a channel that still answers keeps its own.
			await makeRoom(place, "socket", clock);
		}
		await makeRoom(keyFile, "file", clock);
		server.listen(place);
		await once(server, "listening");
		server.on("error", ignore);
		if (posix) {
			chmodSync(place, 0o600);
			assertPrivate(
				place,
				(stat) => stat.isSocket() && stat.uid === euid && (stat.mode & 0o777) === 0o600,
			);
		}
		// Last, so that whoever reads the key finds the hub listening.
		writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 });
		keyWritten = true;
	} catch (error) {
		await shut();
		throw error instanceof ControlChannelError
			? error
			: new ControlChannelError("CONTROL_UNAVAILABLE");
	}
	return Object.freeze({
		close(): Promise<void> {
			closing ??= shut();
			return closing;
		},
	});
}

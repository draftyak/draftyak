import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CONTROL_CONNECTIONS,
	CONTROL_FRAME_BYTES,
	CONTROL_LONGEST_PAUSE_MS,
	CONTROL_PAUSE_MS,
	CONTROL_STEP_MS,
	CONTROL_WORK_MS,
	type ControlChannel,
	ControlChannelError,
	openControlChannel,
} from "../../src/kernel/control.ts";
import { askControl, ControlTestClient, controlKey, framed } from "../support/control-client.ts";
import { FakeClock, settle } from "./fake-clock.ts";

const HELLO = '{"v":1}';

let root: string;
let runPath: string;
let channel: ControlChannel | undefined;
const requests: unknown[] = [];

/** No deadline ends unless a test moves its clock, so a slow computer changes nothing here. */
async function open(
	answer: (request: unknown) => Promise<object> = async () => ({ done: true }),
	clock: FakeClock = new FakeClock(),
): Promise<ControlChannel> {
	channel = await openControlChannel({
		runPath,
		clock,
		answer(request) {
			requests.push(request);
			return answer(request);
		},
	});
	return channel;
}

async function refusal(opening: Promise<unknown>): Promise<string> {
	const error = await opening.then(
		() => expect.unreachable("the channel opened"),
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(ControlChannelError);
	expect(Object.hasOwn(error as object, "cause")).toBe(false);
	return (error as ControlChannelError).code;
}

/** Waits for what the hub does next without moving a fake clock. */
function until(done: () => boolean): Promise<void> {
	return vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000, interval: 2 });
}

beforeEach(() => {
	requests.length = 0;
	root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-control-")));
	runPath = path.join(root, "run");
	mkdirSync(runPath, { mode: 0o700 });
});

afterEach(async () => {
	vi.restoreAllMocks();
	await channel?.close();
	channel = undefined;
	if (path.dirname(root) !== realpathSync.native(os.tmpdir()))
		throw new Error("DYTEST cleanup scope refused");
	rmSync(root, { recursive: true, force: true });
});

describe("the control channel's place", () => {
	it("has a new key for each opening and leaves nothing behind", async () => {
		await open();
		const first = readFileSync(path.join(runPath, "control.key"));
		expect(first).toHaveLength(4 + 16 + 32);
		expect(await askControl(runPath, HELLO)).toEqual({ done: true });
		await channel?.close();
		await channel?.close();
		expect(readdirSync(runPath)).toEqual([]);

		await open();
		const second = readFileSync(path.join(runPath, "control.key"));
		expect(second.subarray(0, 4)).toEqual(first.subarray(0, 4));
		expect(second.subarray(4, 20)).not.toEqual(first.subarray(4, 20));
		expect(second.subarray(20)).not.toEqual(first.subarray(20));
	});

	it("replaces the key of a dead hub but nothing that isn't a plain file", async () => {
		const keyFile = path.join(runPath, "control.key");
		await open();
		const dead = readFileSync(keyFile);
		await channel?.close();
		for (const left of [dead, "DYTEST left over", ""]) {
			writeFileSync(keyFile, left);
			await open();
			expect(await askControl(runPath, HELLO)).toEqual({ done: true });
			await channel?.close();
		}

		mkdirSync(keyFile);
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(lstatSync(keyFile).isDirectory()).toBe(true);
	});

	it("refuses a second channel while the first one answers", async () => {
		await open();
		const key = readFileSync(path.join(runPath, "control.key"));
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(readFileSync(path.join(runPath, "control.key"))).toEqual(key);
		expect(await askControl(runPath, HELLO)).toEqual({ done: true });
	});

	it("leaves a key behind that isn't its own", async () => {
		await open();
		writeFileSync(path.join(runPath, "control.key"), "DYTEST of another channel");
		await channel?.close();
		expect(readFileSync(path.join(runPath, "control.key"), "utf8")).toBe(
			"DYTEST of another channel",
		);
	});

	it("refuses a run folder that isn't a folder and leaves nothing listening", async () => {
		rmSync(runPath, { recursive: true });
		expect(await refusal(open())).toBe("CONTROL_UNAVAILABLE");
		writeFileSync(runPath, "");
		expect(await refusal(open())).toBe("CONTROL_FOLDER");
	});

	it("lets only the owner reach the socket and the key (Windows: Node sets no access list)", {
		tags: ["requires:posix"],
	}, async () => {
		await open();
		for (const name of ["control", "control.key"])
			expect(lstatSync(path.join(runPath, name)).mode & 0o777).toBe(0o600);
		await channel?.close();
		chmodSync(runPath, 0o750);
		expect(await refusal(open())).toBe("CONTROL_FOLDER");
		expect(readdirSync(runPath)).toEqual([]);
		chmodSync(runPath, 0o700);
	});

	it("replaces only a socket that nobody answers (Windows: a pipe is no file)", {
		tags: ["requires:posix"],
	}, async () => {
		const place = path.join(runPath, "control");
		const dead = `require("node:net").createServer().listen(${JSON.stringify(place)}, () => process.kill(process.pid, "SIGKILL"));`;
		expect(spawnSync(process.execPath, ["-e", dead], { timeout: 30_000 }).signal).toBe("SIGKILL");
		expect(lstatSync(place).isSocket()).toBe(true);
		await open();
		expect(await askControl(runPath, HELLO)).toEqual({ done: true });
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(await askControl(runPath, HELLO)).toEqual({ done: true });
		await channel?.close();

		const other = createServer((socket) => socket.end());
		await new Promise<void>((resolve) => other.listen(place, resolve));
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(lstatSync(place).isSocket()).toBe(true);
		await new Promise<void>((resolve) => other.close(() => resolve()));

		const target = path.join(root, "target");
		writeFileSync(target, "DYTEST");
		symlinkSync(target, place);
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(readFileSync(target, "utf8")).toBe("DYTEST");
		rmSync(place);
		writeFileSync(place, "DYTEST");
		expect(await refusal(open())).toBe("CONTROL_PLACE_TAKEN");
		expect(readFileSync(place, "utf8")).toBe("DYTEST");
		expect(existsSync(path.join(runPath, "control.key"))).toBe(false);
	});

	it("refuses a path that is too long for a socket (Windows: a pipe has its own name)", {
		tags: ["requires:posix"],
	}, async () => {
		runPath = path.join(root, "d".repeat(100), "run");
		mkdirSync(runPath, { recursive: true, mode: 0o700 });
		expect(await refusal(open())).toBe("CONTROL_PATH_TOO_LONG");
		expect(readdirSync(runPath)).toEqual([]);
	});
});

describe("the control channel's proofs", () => {
	it("proves the hub with both fresh values and never hands over the secret", async () => {
		await open();
		const [one, other] = [
			await ControlTestClient.connect(runPath),
			await ControlTestClient.connect(runPath),
		];
		const same = Buffer.alloc(32, 7);
		one.socket.write(framed(same));
		const first = (await one.frame()) ?? Buffer.alloc(0);
		one.socket.destroy();
		other.socket.write(framed(same));
		const second = (await other.frame()) ?? Buffer.alloc(0);
		other.socket.destroy();
		expect([first.length, second.length]).toEqual([64, 64]);
		expect(first.subarray(0, 32)).not.toEqual(second.subarray(0, 32));
		expect(first.subarray(32)).not.toEqual(second.subarray(32));
		const { secret } = controlKey(runPath);
		for (const hello of [first, second]) expect(hello.includes(secret)).toBe(false);
	});

	it("gives a wrong or replayed proof no answer and slows down", async () => {
		const clock = new FakeClock();
		await open(undefined, clock);
		const paused = (ms: number) => clock.pending().some((wait) => wait.ms === ms);
		const caught = await ControlTestClient.connect(runPath);
		expect(await caught.greet()).toBe(true);
		const genuine = caught.request(HELLO);
		caught.socket.write(genuine);
		expect(await caught.answer()).toEqual({ done: true });
		requests.length = 0;

		const changed = Buffer.from(genuine);
		changed.writeUInt8(changed.readUInt8(changed.length - 1) ^ 1, changed.length - 1);
		const attempts = [genuine, changed, framed(Buffer.alloc(40))];
		let pause = CONTROL_PAUSE_MS;
		for (const attempt of attempts) {
			const client = await ControlTestClient.connect(runPath);
			expect(await client.greet()).toBe(true);
			client.socket.write(attempt);
			expect(await client.answer()).toBeUndefined();
			await until(() => paused(pause));
			// Whoever comes next waits as well.
			const next = await ControlTestClient.connect(runPath);
			next.socket.write(framed(Buffer.alloc(32)));
			await settle(20);
			expect(next.socket.bytesRead).toBe(0);
			clock.advance(pause);
			expect(await next.frame()).toHaveLength(64);
			next.socket.destroy();
			pause *= 2;
		}
		expect(requests).toEqual([]);
		expect(await askControl(runPath, HELLO)).toEqual({ done: true });

		for (let wrong = 0; wrong < 9; wrong++) {
			const client = await ControlTestClient.connect(runPath);
			await client.greet();
			client.socket.write(framed(Buffer.alloc(40)));
			await client.closed;
			await until(() => paused(Math.min(CONTROL_LONGEST_PAUSE_MS, CONTROL_PAUSE_MS * 2 ** wrong)));
			clock.advance(CONTROL_LONGEST_PAUSE_MS);
		}
		expect(requests).toHaveLength(1);
	});

	it("hands over strict JSON and says undefined for anything else", async () => {
		await open();
		for (const text of ["{", '{"a":1,"a":2}', "DYTEST", '{"v":1} {}'])
			expect(await askControl(runPath, text)).toEqual({ done: true });
		expect(requests).toEqual([undefined, undefined, undefined, undefined]);
		expect(await askControl(runPath, '{"v":1,"input":{}}')).toEqual({ done: true });
		expect(requests.at(-1)).toEqual({ v: 1, input: {} });
	});
});

describe("the control channel's bounds", () => {
	it("closes on a frame that is empty, too large, cut or followed by more", async () => {
		await open();
		for (const first of [
			framed(Buffer.alloc(0)),
			framed(Buffer.alloc(31)),
			framed(Buffer.alloc(33)),
			framed(Buffer.alloc(8), 0xffffffff),
			Buffer.from("GET / HTTP/1.1\r\n\r\n"),
		]) {
			const client = await ControlTestClient.connect(runPath);
			client.socket.write(first);
			expect(await client.frame()).toBeUndefined();
		}
		const wrongs: ((client: ControlTestClient) => void)[] = [
			(client) => client.socket.write(framed(Buffer.alloc(8), CONTROL_FRAME_BYTES + 1)),
			(client) => client.socket.write(framed(Buffer.alloc(32))),
			(client) => client.socket.end(client.request(HELLO).subarray(0, -1)),
			(client) => client.socket.write(Buffer.concat([client.request(HELLO), Buffer.alloc(1)])),
			(client) =>
				client.socket.write(Buffer.concat([client.request(HELLO), client.request(HELLO)])),
		];
		for (const send of wrongs) {
			const client = await ControlTestClient.connect(runPath);
			expect(await client.greet()).toBe(true);
			send(client);
			expect(await client.frame()).toBeUndefined();
		}
		expect(requests).toEqual([]);

		const largest = `{"v":"${"x".repeat(CONTROL_FRAME_BYTES - 32 - 8)}"}`;
		expect(await askControl(runPath, largest)).toEqual({ done: true });
		await expect(askControl(runPath, `${largest} `)).resolves.toBeUndefined();
		expect(requests).toHaveLength(1);
	});

	it("gives each step only so long", async () => {
		const clock = new FakeClock();
		await open(undefined, clock);
		const silent = await ControlTestClient.connect(runPath);
		await until(() => clock.pending().length === 1);
		clock.advance(CONTROL_STEP_MS - 1);
		await settle(20);
		expect(silent.socket.destroyed).toBe(false);
		clock.advance(1);
		expect(await silent.frame()).toBeUndefined();

		const slow = await ControlTestClient.connect(runPath);
		expect(await slow.greet()).toBe(true);
		const request = slow.request(HELLO);
		slow.socket.write(request.subarray(0, 20));
		await until(() => clock.pending().length === 1);
		clock.advance(CONTROL_STEP_MS);
		expect(await slow.frame()).toBeUndefined();
		expect(requests).toEqual([]);
	});

	it("serves one at a time, keeps a short line and turns the rest away", async () => {
		const running: (() => void)[] = [];
		await open(
			() => new Promise((resolve) => running.push(() => resolve({ turn: requests.length }))),
		);
		const first = askControl(runPath, HELLO);
		await until(() => running.length === 1);
		const second = askControl(runPath, HELLO);
		const waiting = await Promise.all(
			Array.from({ length: CONTROL_CONNECTIONS - 2 }, () => ControlTestClient.connect(runPath)),
		);
		const over = await ControlTestClient.connect(runPath).catch(() => undefined);
		await over?.closed;
		await settle(20);
		expect(running).toHaveLength(1);
		for (const client of waiting) expect(client.socket.destroyed).toBe(false);
		running[0]?.();
		expect(await first).toEqual({ turn: 1 });
		for (const client of waiting) client.socket.destroy();
		await until(() => running.length === 2);
		running[1]?.();
		expect(await second).toEqual({ turn: 2 });
	});
});

describe("what the control channel leaves in memory", () => {
	const PIN = "918273645";
	const REQUEST = `{"pin":"${PIN}"}`;

	/** How many buffers of the hub hold these bytes: its sockets' own and the ones it copied to. */
	function observe(): (bytes: string | Buffer) => number {
		const received = vi.spyOn(Socket.prototype, "push");
		const allocated = vi.spyOn(Buffer, "alloc");
		return (bytes) =>
			[
				...received.mock.calls.map(([chunk]) => chunk as Buffer | null),
				...allocated.mock.results.map(({ value }) => value as Buffer),
			].filter((held) => held?.includes(bytes)).length;
	}

	it("erases a request before the work on it begins", async () => {
		const holding = observe();
		const held: number[] = [];
		await open(async () => {
			held.push(holding(PIN));
			return { done: true };
		});
		expect(await askControl(runPath, REQUEST)).toEqual({ done: true });
		expect(requests).toEqual([{ pin: PIN }]);
		expect(Buffer.alloc).toHaveBeenCalledWith(32 + REQUEST.length);
		expect(held).toEqual([0]);
	});

	it.each<[string, (client: ControlTestClient) => Buffer]>([
		["has a wrong proof", () => framed(Buffer.concat([Buffer.alloc(32), Buffer.from(REQUEST)]))],
		["is cut", (client) => client.request(REQUEST).subarray(0, -1)],
		[
			"is followed by another",
			(client) => Buffer.concat([client.request(REQUEST), client.request(REQUEST)]),
		],
	])("erases a request that %s", async (_name, bytes) => {
		const holding = observe();
		await open();
		const client = await ControlTestClient.connect(runPath);
		expect(await client.greet()).toBe(true);
		client.socket.end(bytes(client));
		expect(await client.frame()).toBeUndefined();
		await channel?.close();
		expect(requests).toEqual([]);
		expect(Buffer.alloc).toHaveBeenCalledWith(32 + REQUEST.length);
		expect(holding(PIN)).toBe(0);
	});

	it("forgets its secret when it closes", async () => {
		const holding = observe();
		await open();
		const { secret } = controlKey(runPath);
		expect(holding(secret)).toBe(1);
		await channel?.close();
		expect(holding(secret)).toBe(0);
	});
});

describe("closing the control channel", () => {
	it("lets a running request finish, ends the others and takes no more", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<object>();
		await open(() => {
			started.resolve();
			return finish.promise;
		});
		const { place } = controlKey(runPath);
		const running = askControl(runPath, HELLO);
		await started.promise;
		const waiting = await ControlTestClient.connect(runPath);
		waiting.socket.write(framed(Buffer.alloc(32)));

		const closed = vi.fn();
		const closing = channel?.close().then(closed);
		await settle(20);
		expect(closed).not.toHaveBeenCalled();
		expect(existsSync(path.join(runPath, "control.key"))).toBe(false);
		// Windows keeps this one waiting until the running request has ended.
		const late = connect(place).on("error", () => {});
		const ended = new Promise((resolve) => late.once("close", resolve));
		late.write(framed(Buffer.alloc(32)));

		finish.resolve({ kept: true });
		expect(await running).toEqual({ kept: true });
		await closing;
		await Promise.all([waiting.closed, ended]);
		expect([waiting.socket.bytesRead, late.bytesRead]).toEqual([0, 0]);
		expect(requests).toHaveLength(1);
		expect(readdirSync(runPath)).toEqual([]);
	});

	it("waits for the work even when its client has gone", async () => {
		const finish = Promise.withResolvers<object>();
		await open(() => finish.promise);
		const gone = await ControlTestClient.connect(runPath);
		expect(await gone.greet()).toBe(true);
		gone.socket.write(gone.request(HELLO));
		await until(() => requests.length === 1);
		gone.socket.destroy();
		await gone.closed;

		const closed = vi.fn();
		const closing = channel?.close().then(closed);
		await settle(200);
		expect(closed).not.toHaveBeenCalled();
		finish.resolve({ done: true });
		await closing;
	});

	it("ends the pause after a wrong proof", async () => {
		const clock = new FakeClock();
		await open(undefined, clock);
		const client = await ControlTestClient.connect(runPath);
		expect(await client.greet()).toBe(true);
		client.socket.write(framed(Buffer.alloc(40)));
		await until(() => clock.pending().some((wait) => wait.ms === CONTROL_PAUSE_MS));
		const closed = vi.fn();
		void channel?.close().then(closed);
		await until(() => closed.mock.calls.length === 1);
	});

	it("doesn't wait longer than the request may take", async () => {
		const clock = new FakeClock();
		await open(() => new Promise(() => {}), clock);
		const stuck = askControl(runPath, HELLO);
		await until(() => requests.length === 1);
		const closing = channel?.close();
		await until(() => clock.pending().some((wait) => wait.ms === CONTROL_WORK_MS));
		clock.advance(CONTROL_WORK_MS);
		expect(await stuck).toEqual({ v: 1, ok: false, code: "TIMED_OUT" });
		await closing;
	});

	it("names no reason when the work throws", async () => {
		await open(() => Promise.reject(new Error("DYTEST private path C:\\DYTEST")));
		expect(await askControl(runPath, HELLO)).toEqual({ v: 1, ok: false, code: "UNAVAILABLE" });
	});
});

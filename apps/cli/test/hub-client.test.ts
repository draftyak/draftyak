import { randomBytes } from "node:crypto";
import {
	chmodSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ControlFailure, type HubInput, requestHub } from "../src/control/client.ts";
import { type FakeHub, type FakeHubOptions, fakeHub, frame } from "./fake-hub.ts";

/** The system's code for a key file that can't be opened. */
const fault = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		openSync: (...input: Parameters<typeof fs.openSync>) => {
			if (fault.code) throw Object.assign(new Error("DYTEST"), { code: fault.code });
			return fs.openSync(...input);
		},
	};
});

// One frame with the client's fresh value: all that a stranger ever gets.
const HELLO_BYTES = 4 + 32;
const hubs: FakeHub[] = [];

async function hub(options?: FakeHubOptions): Promise<FakeHub> {
	const opened = await fakeHub(options);
	hubs.push(opened);
	return opened;
}
async function failure(folder: string, input?: HubInput): Promise<string> {
	const error = await requestHub(folder, "status", input).then(
		() => expect.unreachable("the request went through"),
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(ControlFailure);
	expect(Object.hasOwn(error as object, "cause")).toBe(false);
	expect((error as Error).message).toBe("Control request failed.");
	return (error as ControlFailure).code;
}

afterEach(async () => {
	fault.code = undefined;
	vi.restoreAllMocks();
	for (const opened of hubs.splice(0)) await opened.close();
});

it("sends the request and hands over the result", async () => {
	const { folder, requests } = await hub({ answer: () => ({ v: 1, ok: true, result: { a: 1 } }) });
	const pin = Buffer.from("123456");
	expect(await requestHub(folder, "device.confirm", { device: 'D"1', pin })).toEqual({ a: 1 });
	expect(requests).toEqual([
		{ command: "device.confirm", input: { device: 'D"1', pin: "123456" } },
	]);
});

it("passes on the hub's fixed code", async () => {
	const { folder } = await hub({ answer: () => ({ v: 1, ok: false, code: "PIN_INVALID" }) });
	expect(await failure(folder)).toBe("PIN_INVALID");
});

it("sends no request to anyone who can't prove that they know the secret", async () => {
	let genuine: Buffer | undefined;
	const { folder: real } = await hub({
		answer: () => ({ v: 1, ok: true, result: {} }),
		hello: (_theirs, right) => {
			genuine = right;
			return right;
		},
	});
	await requestHub(real, "status");
	const wrong: ((theirs: Buffer, right: Buffer) => Buffer)[] = [
		() => randomBytes(64),
		// Mirrors what the client sent.
		(theirs) => Buffer.concat([theirs, randomBytes(32)]),
		(_theirs, right) => Buffer.concat([randomBytes(32), right.subarray(32)]),
		// A hello that was right for another connection.
		() => genuine ?? Buffer.alloc(0),
	];
	for (const hello of wrong) {
		const stranger = await hub({ hello });
		expect(await failure(stranger.folder, { pin: Buffer.from("123456") })).toBe("HUB_UNVERIFIED");
		expect(stranger.received()).toBe(HELLO_BYTES);
		expect(stranger.requests).toEqual([]);
	}
});

it("leaves neither the PIN nor the secret in memory, whether it is answered or not", async () => {
	for (const answer of [() => ({ v: 1, ok: true, result: {} }), undefined]) {
		const { folder, secret } = await hub(answer && { answer });
		const made = [vi.spyOn(Buffer, "concat"), vi.spyOn(Buffer, "alloc")];
		const pin = Buffer.from("918273");
		const asked = requestHub(folder, "device.confirm", { pin });
		if (answer) await asked;
		else await expect(asked).rejects.toMatchObject({ code: "HUB_NO_ANSWER" });
		const buffers = made.flatMap(({ mock }) => mock.results.map(({ value }) => value as Buffer));
		vi.restoreAllMocks();
		const text = '{"v":1,"command":"device.confirm","input":{"pin":"918273"}}';
		expect(buffers.filter(({ length }) => length === text.length)).toHaveLength(1);
		for (const value of [pin, secret])
			expect(buffers.filter((bytes) => bytes.includes(value))).toEqual([]);
		// The caller's own, which the terminal erases.
		expect(pin.toString()).toBe("918273");
	}
});

it("waits 20 seconds for a hub that falls silent", async () => {
	const wait = Socket.prototype.setTimeout;
	const patience = vi.spyOn(Socket.prototype, "setTimeout").mockImplementation(function (
		this: Socket,
		_ms,
		done,
	) {
		return wait.call(this, 300, done);
	});
	expect(await failure((await hub({ silent: "hello" })).folder)).toBe("HUB_BUSY");
	expect(await failure((await hub({ silent: "answer" })).folder)).toBe("HUB_NO_ANSWER");
	expect(patience.mock.calls.map(([ms]) => ms)).toEqual([20_000, 20_000]);
});

it("says how far it came when the hub breaks off", async () => {
	expect(await failure((await hub({ hello: () => undefined })).folder)).toBe("HUB_BUSY");
	expect(await failure((await hub({ hello: () => Buffer.alloc(63) })).folder)).toBe("HUB_BUSY");
	expect(await failure((await hub()).folder)).toBe("HUB_NO_ANSWER");
	const answer = () => ({ v: 1, ok: true, result: {} });
	const wrongReplies: ((right: Buffer) => Buffer)[] = [
		(right) => right.subarray(0, -1),
		(right) => {
			const changed = Buffer.from(right);
			changed.writeUInt8(changed.readUInt8(20) ^ 1, 20);
			return changed;
		},
		() => frame(Buffer.alloc(40)),
		() => frame(Buffer.alloc(32)),
		() => Buffer.from("ffffffff", "hex"),
	];
	for (const reply of wrongReplies)
		expect(await failure((await hub({ answer, reply })).folder)).toBe("HUB_NO_ANSWER");
	for (const wrong of [
		{},
		[],
		{ v: 2, ok: true, result: {} },
		{ v: 1, ok: true },
		{ v: 1, ok: true, result: {}, code: "PIN_INVALID" },
		{ v: 1, ok: "no", code: "PIN_INVALID" },
		{ v: 1, ok: false, code: 7 },
	])
		expect(await failure((await hub({ answer: () => wrong })).folder)).toBe("HUB_NO_ANSWER");
});

it("finds no hub without a proper key file", async () => {
	const opened = await hub();
	const key = path.join(opened.run, "control.key");
	const bytes = readFileSync(key);
	expect(await failure(path.join(opened.folder, "missing"))).toBe("DATA_DIR_INVALID");
	expect(await failure(key)).toBe("HUB_NOT_FOUND");
	for (const code of ["EACCES", "EPERM"]) {
		fault.code = code;
		expect(await failure(opened.folder)).toBe("ACCESS_REFUSED");
	}
	fault.code = undefined;

	truncateSync(key, bytes.length - 1);
	expect(await failure(opened.folder)).toBe("HUB_KEY_INVALID");
	writeFileSync(key, Buffer.concat([bytes, Buffer.alloc(1)]));
	expect(await failure(opened.folder)).toBe("HUB_KEY_INVALID");
	writeFileSync(key, Buffer.concat([Buffer.from("DYC\x02"), bytes.subarray(4)]));
	expect(await failure(opened.folder)).toBe("HUB_KEY_INVALID");
	expect(opened.received()).toBe(0);

	writeFileSync(key, bytes);
	await opened.stop();
	expect(await failure(opened.folder)).toBe("HUB_NOT_FOUND");
	rmSync(key);
	expect(await failure(opened.folder)).toBe("HUB_NOT_FOUND");
	rmSync(opened.run, { recursive: true });
	writeFileSync(opened.run, "");
	expect(await failure(opened.folder)).toBe("RUN_FOLDER_INVALID");
});

it("trusts no folder or key that others can open (Windows: Node sees no access list)", {
	tags: ["requires:posix"],
}, async () => {
	const opened = await hub({ answer: () => ({ v: 1, ok: true, result: {} }) });
	const key = path.join(opened.run, "control.key");
	for (const [place, open, closed] of [
		[opened.run, 0o750, 0o700],
		[opened.run, 0o701, 0o700],
		[key, 0o640, 0o600],
		[key, 0o604, 0o600],
	] as const) {
		chmodSync(place, open);
		expect(await failure(opened.folder)).toBe("DATA_DIR_NOT_PRIVATE");
		chmodSync(place, closed);
	}
	expect(await requestHub(opened.folder, "status")).toEqual({});
	renameSync(key, path.join(opened.run, "moved.key"));
	symlinkSync(path.join(opened.run, "moved.key"), key);
	expect(await failure(opened.folder)).toBe("HUB_KEY_INVALID");
	expect(opened.requests).toHaveLength(1);
});

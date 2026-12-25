// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	DesktopBridge,
	DesktopCall,
	DesktopReview,
} from "../../src/desktop/desktop-bridge.ts";
import { createDesktopPlatform } from "../../src/desktop/desktop-platform.ts";
import { NativeCallError, nativeBridge } from "../../src/desktop/native-bridge.ts";
import { createEventSession } from "../../src/platform/event-session.ts";
import { id } from "./desktop-fixtures.ts";

const native = vi.hoisted(() => ({
	invoke: vi.fn(),
	isTauri: vi.fn(),
	Channel: class {
		readonly receive: (message: unknown) => void;
		constructor(receive: (message: unknown) => void) {
			this.receive = receive;
		}
	},
}));
vi.mock("@tauri-apps/api/core", () => native);

const READY = '{"cursor":"one","type":"ready"}';
const OLDER = `1700000000000.${id(1)}`;

/** One call as the native app sees it, answered by the test. */
interface Asked {
	readonly command: string;
	readonly args: Readonly<Record<string, unknown>> | undefined;
	readonly answer: (value: unknown) => void;
	readonly refuse: (reason: unknown) => void;
}
let asked: Asked[] = [];

beforeEach(() => {
	vi.resetAllMocks();
	asked = [];
	native.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		asked.push({ command, args, answer: resolve, refuse: reject });
		return promise;
	});
});

function bridge(): DesktopBridge {
	native.isTauri.mockReturnValueOnce(true);
	const present = nativeBridge();
	if (present === null) throw new Error("DYTEST no native bridge");
	return present;
}
function last(command: string): Asked {
	const call = asked.at(-1);
	if (call?.command !== command) throw new Error(`DYTEST ${command} was not called`);
	return call;
}
function frames({ args }: Asked): (frame: unknown) => void {
	const channel = args?.channel;
	if (!(channel instanceof native.Channel)) throw new Error("DYTEST no channel was given");
	return channel.receive;
}
/** What became of a promise once every pending callback has run. */
async function stateOf(promise: Promise<unknown>): Promise<unknown> {
	let state: unknown = "pending";
	void promise.then(
		(value) => {
			state = value;
		},
		(error: unknown) => {
			state = error instanceof NativeCallError ? error.code : error;
		},
	);
	await new Promise((resolve) => setTimeout(resolve));
	return state;
}
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const live = (): AbortSignal => new AbortController().signal;
const call = (changes: Partial<DesktopCall> = {}): DesktopCall => ({
	operation: "status",
	id: null,
	before: null,
	body: null,
	...changes,
});

it("is missing in a browser and calls nothing there", () => {
	native.isTauri.mockReturnValueOnce(false);
	expect(nativeBridge()).toBeNull();
	expect(asked).toEqual([]);
});

describe("requests", () => {
	it("name an operation and give back the bytes of its answer", async () => {
		const body = bytes('{"synthetic":"\u00e9"}');
		const requests: readonly [DesktopCall, unknown][] = [
			[call(), body.slice().buffer],
			[call({ operation: "pageMessages", id: id(3), before: OLDER }), [...body]],
			[call({ id: id(3), before: id(4) }), body.slice().buffer],
			[call({ id: id(3), before: "0" }), body.slice().buffer],
			[call({ id: id(3), before: "999999999999999" }), body.slice().buffer],
			[call({ operation: "putOwnerSettings", body }), body.slice().buffer],
		];
		for (const [request, answer] of requests) {
			const reply = bridge().request(request, live());
			const { args, answer: give } = last("hub_request");
			expect(args).toEqual({
				...request,
				body: request.body === null ? null : '{"synthetic":"\u00e9"}',
			});
			give(answer);
			await expect(reply).resolves.toEqual({ status: 200, body });
		}
	});

	it.each([
		["INVALID_REQUEST", 400],
		["FORBIDDEN", 403],
		["NOT_FOUND", 404],
		["UNAVAILABLE", 503],
	])("give the hub's own refusal %s its status again", async (code, status) => {
		const reply = bridge().request(call(), live());
		last("hub_request").refuse(code);
		await expect(reply).resolves.toEqual({ status, body: bytes(JSON.stringify({ code })) });
	});

	it("report an operation that the native app doesn't know as one that the hub doesn't have", async () => {
		const platform = createDesktopPlatform(bridge());
		const list = platform.listPlugins(live());
		last("hub_request").refuse("HUB_OPERATION_FORBIDDEN");
		await expect(list).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("keep the fixed code of any other failure and nothing else of it", async () => {
		for (const [reason, code] of [
			["HUB_UNANSWERED", "HUB_UNANSWERED"],
			["HUB_TOO_MANY_CALLS", "HUB_TOO_MANY_CALLS"],
			["invalid args `body` for command `hub_request`: DYTEST", "NATIVE_CALL_FAILED"],
			[new Error("DYTEST"), "NATIVE_CALL_FAILED"],
			[undefined, "NATIVE_CALL_FAILED"],
		] as const) {
			const reply = bridge().request(call(), live());
			last("hub_request").refuse(reason);
			const failure = await reply.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(NativeCallError);
			expect(failure).toMatchObject({ code, message: "Native app call failed" });
		}
		for (const answer of [null, "{}", { status: 200 }, 7]) {
			const reply = bridge().request(call(), live());
			last("hub_request").answer(answer);
			await expect(reply).rejects.toMatchObject({ code: "HUB_ANSWER_INVALID" });
		}
	});

	it("may carry a long body only where a whole draft is saved", async () => {
		const save = "saveDraftRevision" as "putOwnerSettings";
		const draft = new Uint8Array(1_048_576).fill(32);
		const reply = bridge().request(call({ operation: save, id: id(3), body: draft }), live());
		expect(last("hub_request").args?.body).toHaveLength(1_048_576);
		last("hub_request").answer([123, 125]);
		await expect(reply).resolves.toMatchObject({ status: 200 });
		for (const [operation, length] of [
			[save, 1_048_577],
			["putOwnerSettings", 4097],
			["discardDraft" as "putOwnerSettings", 4097],
		] as const)
			await expect(
				bridge().request(call({ operation, body: new Uint8Array(length) }), live()),
			).rejects.toMatchObject({ code: "HUB_REQUEST_INVALID" });
		expect(asked).toHaveLength(1);
	});

	it("are refused at once in a form that the isolation frame would drop", async () => {
		for (const refused of [
			call({ operation: "../settings" as "status" }),
			call({ operation: "" as "status" }),
			call({ id: "1" }),
			call({ id: "01jaz3w3b6q8m2v0g5t9k4x7rh" }),
			call({ before: "older" }),
			call({ before: "01" }),
			call({ before: "1000000000000000" }),
			call({ body: new Uint8Array(4097) }),
			call({ body: Uint8Array.of(0xff) }),
		])
			await expect(bridge().request(refused, live())).rejects.toMatchObject({
				code: "HUB_REQUEST_INVALID",
			});
		expect(asked).toEqual([]);
	});

	it("settle after an abort only when the native call has ended", async () => {
		const controller = new AbortController();
		const native = bridge();
		const reply = native.request(call(), controller.signal);
		controller.abort();
		expect(await stateOf(reply)).toBe("pending");
		last("hub_request").refuse("HUB_UNANSWERED");
		expect(await stateOf(reply)).toBe("HUB_UNANSWERED");
		await expect(native.request(call(), controller.signal)).rejects.toMatchObject({
			code: "NATIVE_CALL_ENDED",
		});
		expect(asked).toHaveLength(1);
	});
});

describe("events", () => {
	it("pass on every frame, also those that come after the native answer", async () => {
		const received: string[] = [];
		const stream = bridge().subscribe("zero", live(), (frame) => received.push(frame));
		const events = last("hub_events");
		expect(events.args).toEqual({ after: "zero", channel: expect.any(native.Channel) });
		const receive = frames(events);
		receive(READY);
		events.answer(3);
		expect(await stateOf(stream)).toBe("pending");
		receive("two");
		expect(await stateOf(stream)).toBe("pending");
		receive("three");
		await expect(stream).resolves.toBeUndefined();
		expect(received).toEqual([READY, "two", "three"]);
		expect(asked).toHaveLength(1);
	});

	it.each(["HUB_EVENTS_TOO_SLOW", "HUB_DISCONNECTED", "HUB_TRUST_CHANGED"])(
		"end with the native code %s",
		async (code) => {
			const stream = bridge().subscribe(null, live(), () => {});
			last("hub_events").refuse(code);
			await expect(stream).rejects.toMatchObject({ code });
		},
	);

	it("stop natively after an abort and settle only when both calls have ended", async () => {
		const controller = new AbortController();
		const receive = vi.fn();
		const stream = bridge().subscribe(null, controller.signal, receive);
		const events = last("hub_events");
		controller.abort();
		const stop = last("hub_events_stop");
		frames(events)(READY);
		expect(receive).not.toHaveBeenCalled();
		events.answer(1);
		expect(await stateOf(stream)).toBe("pending");
		stop.answer(null);
		await expect(stream).resolves.toBeUndefined();
		expect(asked.map(({ command }) => command)).toEqual(["hub_events", "hub_events_stop"]);
	});

	it("stop a stream again that the native app opened after its stop", async () => {
		const controller = new AbortController();
		const receive = vi.fn();
		const stream = bridge().subscribe(null, controller.signal, receive);
		const events = last("hub_events");
		controller.abort();
		last("hub_events_stop").answer(null);
		expect(await stateOf(stream)).toBe("pending");
		frames(events)(READY);
		expect(asked).toHaveLength(3);
		events.answer(1);
		last("hub_events_stop").answer(null);
		await expect(stream).resolves.toBeUndefined();
		// Nothing that is still on its way may end the next stream.
		frames(events)(READY);
		expect(asked).toHaveLength(3);
		expect(receive).not.toHaveBeenCalled();
	});

	it.each<[reason: string, ask: (native: DesktopBridge, events: Asked) => unknown]>([
		["a frame arrives", (_, events) => frames(events)(READY)],
		["another stream is wanted", (native) => native.subscribe(null, live(), () => {})],
	])("stop again when %s before the first stop is answered", async (_, ask) => {
		const controller = new AbortController();
		const receive = vi.fn();
		const native = bridge();
		const stream = native.subscribe(null, controller.signal, receive);
		const events = last("hub_events");
		controller.abort();
		const early = last("hub_events_stop");
		ask(native, events);
		expect(asked).toHaveLength(2);
		early.answer(null);
		expect(await stateOf(stream)).toBe("pending");
		expect(asked).toHaveLength(3);
		const late = last("hub_events_stop");
		events.answer(1);
		expect(await stateOf(stream)).toBe("pending");
		late.answer(null);
		await expect(stream).resolves.toBeUndefined();
		expect(receive).not.toHaveBeenCalled();
	});

	it("give way to a newer stream, which opens only after them", async () => {
		const native = bridge();
		const receive = vi.fn();
		const first = native.subscribe(null, live(), receive);
		const before = last("hub_events");
		const second = native.subscribe("zero", live(), receive);
		last("hub_events_stop").answer(null);
		expect(await stateOf(second)).toBe("pending");
		expect(asked).toHaveLength(2);
		before.answer(0);
		await expect(first).resolves.toBeUndefined();
		expect(await stateOf(second)).toBe("pending");
		const events = last("hub_events");
		expect(events.args).toMatchObject({ after: "zero" });
		frames(events)(READY);
		events.answer(1);
		await expect(second).resolves.toBeUndefined();
		expect(receive.mock.calls).toEqual([[READY]]);
	});

	it("end when the page can't take a frame", async () => {
		const receive = vi.fn(() => {
			throw new Error("DYTEST");
		});
		const stream = bridge().subscribe(null, live(), receive);
		const events = last("hub_events");
		frames(events)(READY);
		frames(events)(READY);
		last("hub_events_stop").answer(null);
		events.answer(2);
		await expect(stream).rejects.toMatchObject({ code: "NATIVE_CALL_ENDED" });
		expect(receive).toHaveBeenCalledTimes(1);
	});

	it("start only at a cursor", async () => {
		for (const after of ["\u00e9", "c".repeat(513), 7 as unknown as string])
			await expect(bridge().subscribe(after, live(), () => {})).rejects.toMatchObject({
				code: "HUB_REQUEST_INVALID",
			});
		expect(asked).toEqual([]);
	});
});

describe("live updates", () => {
	const ready = (cursor: string): string => JSON.stringify({ type: "ready", cursor });
	const event = (cursor: string, kind: string): string =>
		JSON.stringify({ type: "event", cursor, kind, ids: [id(2)] });
	const pass = (milliseconds: number): Promise<unknown> =>
		vi.advanceTimersByTimeAsync(milliseconds);

	/** The session of an open page, which has read everything up to the cursor "1". */
	async function follow() {
		const platform = createDesktopPlatform(bridge());
		const refetch = vi.fn(async () => {});
		const session = createEventSession({ platform, refetch });
		session.start();
		const events = last("hub_events");
		expect(events.args).toMatchObject({ after: null });
		frames(events)(ready("1"));
		await pass(0);
		expect(refetch).toHaveBeenCalledTimes(1);
		return { events, refetch, session, platform };
	}
	async function end({ session, platform }: Awaited<ReturnType<typeof follow>>, events: Asked) {
		const closed = session.close();
		last("hub_events_stop").answer(null);
		events.answer(0);
		await closed;
		await platform.close();
	}

	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("read again for a new message, a waiting send and a changed account", async () => {
		const page = await follow();
		for (const [index, kind] of [
			"messages.changed",
			"outbox.changed",
			"accounts.changed",
		].entries()) {
			const cursor = String(index + 2);
			frames(page.events)(event(cursor, kind));
			await pass(0);
			expect(page.refetch).toHaveBeenCalledTimes(index + 2);
			expect(page.session.getState().refresh).toEqual({ status: "current", cursor });
		}
		await end(page, page.events);
	});

	it.each<[loss: string, lose: (events: Asked) => void]>([
		["the hub is gone", (events) => events.refuse("HUB_DISCONNECTED")],
		["the page was too slow", (events) => events.refuse("HUB_EVENTS_TOO_SLOW")],
		["the hub has closed it", (events) => events.answer(2)],
	])("go on from what was read when %s", async (_, lose) => {
		const page = await follow();
		frames(page.events)(event("2", "messages.changed"));
		await pass(0);
		lose(page.events);
		await pass(250);
		const events = last("hub_events");
		expect(events).not.toBe(page.events);
		expect(events.args).toMatchObject({ after: "2" });
		frames(events)(ready("2"));
		await pass(0);
		expect(page.refetch).toHaveBeenCalledTimes(3);
		expect(page.session.getState()).toMatchObject({
			connection: { status: "streaming" },
			refresh: { status: "current" },
		});
		await end(page, events);
	});

	it.each(["cursor_expired", "epoch_changed", "resync_required"])(
		"start afresh when the hub answers a cursor with %s",
		async (reason) => {
			const page = await follow();
			page.events.refuse("HUB_DISCONNECTED");
			await pass(250);
			const old = last("hub_events");
			expect(old.args).toMatchObject({ after: "1" });
			frames(old)(JSON.stringify({ type: "reset", reason }));
			last("hub_events_stop").answer(null);
			old.answer(1);
			await pass(500);
			const events = last("hub_events");
			expect(events.args).toMatchObject({ after: null });
			expect(page.refetch).toHaveBeenCalledTimes(1);
			frames(events)(ready("9"));
			await pass(0);
			expect(page.refetch).toHaveBeenCalledTimes(2);
			expect(page.session.getState().refresh).toEqual({ status: "current", cursor: "9" });
			await end(page, events);
		},
	);
});

describe("reviews", () => {
	const reviews: readonly [DesktopReview, string, Record<string, unknown>][] = [
		[{ kind: "send", ids: [id(5)] }, "review_open", { kind: "send", id: id(5) }],
		[{ kind: "device-revocation", ids: [id(2)] }, "device_removal_open", { id: id(2) }],
		[
			{ kind: "pair-confirm", ids: [id(2)], preset: "desktop" },
			"admin_open",
			{ kind: "pair-confirm", ids: [id(2)], preset: "desktop" },
		],
		[
			{ kind: "plugin.install", ids: [id(40), id(41)] },
			"admin_open",
			{ kind: "plugin.install", ids: [id(40), id(41)] },
		],
	];

	it.each(reviews)("open %j in the trusted window", async (review, command, args) => {
		const opened = bridge().openReview(review, live());
		expect(last(command).args).toEqual(args);
		last(command).answer("opened");
		await expect(opened).resolves.toBe("opened");
	});

	it("say why nothing was opened", async () => {
		const [[review]] = reviews as [(typeof reviews)[number]];
		for (const code of ["FORBIDDEN", "STALE", "HUB_NOT_READY"]) {
			const opened = bridge().openReview(review, live());
			last("review_open").refuse(code);
			await expect(opened).resolves.toBe(code);
		}
		const opened = bridge().openReview(review, live());
		last("review_open").answer("approved");
		await expect(opened).resolves.toBe("UNAVAILABLE");
		const calls = asked.length;
		for (const malformed of [
			{ kind: "send", ids: [id(5)], statement: "DYTEST" },
			{ kind: "device-revocation", ids: [id(2)], pin: "123456" },
			{ kind: "device-revocation", ids: [id(2), id(3)] },
			{ kind: "device-revocation", ids: ["01jaz3w3b6q8m2v0g5t9k4x7rh"] },
		] as unknown as DesktopReview[])
			await expect(bridge().openReview(malformed, live())).resolves.toBe("HUB_REQUEST_INVALID");
		expect(asked).toHaveLength(calls);
	});
});

it("closes by ending its stream and waiting for every call", async () => {
	const native = bridge();
	const reply = native.request(call(), live());
	const request = last("hub_request");
	const stream = native.subscribe(null, live(), () => {});
	const events = last("hub_events");
	const closed = native.close();
	expect(native.close()).toBe(closed);
	last("hub_events_stop").answer(null);
	events.answer(0);
	await stream;
	expect(await stateOf(closed)).toBe("pending");
	request.answer(bytes("{}").buffer);
	await expect(reply).resolves.toEqual({ status: 200, body: bytes("{}") });
	await expect(closed).resolves.toBeUndefined();
	for (const late of [
		native.request(call(), live()),
		native.subscribe(null, live(), () => {}),
		native.openReview({ kind: "send", ids: [id(5)] }, live()),
	])
		await expect(late).rejects.toMatchObject({ code: "NATIVE_CALL_ENDED" });
	expect(asked).toHaveLength(3);
});

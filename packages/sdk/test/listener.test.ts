import type { HostMethod } from "@draftyak/protocol/host-channel";
import type { ListenerRef } from "@draftyak/protocol/listener-v1";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginContext, type HostSocket } from "../src/context.ts";
import { PluginError } from "../src/errors.ts";
import { HostError, type HostHandler, memoryHost } from "../src/host.ts";
import {
	beginListener,
	followListeners,
	type ListenerCandidate,
	type ListenerScope,
} from "../src/listener.ts";
import { EVENTS, LEASE, type ListenerFixture, listenerFixture, ref } from "./listener-fixture.ts";

const API = "https://api.example.com/";
const denied = { code: "DENIED" };
const refused = (code: string) => ({ result: { code } });
const fixtures: ListenerFixture[] = [];
function fixture(handler?: HostHandler): ListenerFixture {
	const created = listenerFixture(handler);
	fixtures.push(created);
	return created;
}
afterEach(() => {
	for (const { host } of fixtures.splice(0)) host.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});
const code = (run: () => unknown): unknown => {
	try {
		return run();
	} catch (error) {
		return error instanceof PluginError ? error.result.code : error;
	}
};
const uses = (scope: ListenerScope, socket: HostSocket): [HostMethod, () => Promise<unknown>][] => [
	["host/fetch", () => scope.fetch(API)],
	["host/changed", () => scope.changed("cursor-1")],
	["host/ws.open", () => scope.ws.open(EVENTS)],
	["host/ws.send", () => socket.sendAck("envelope-1")],
	["host/ws.close", () => socket.close()],
];
const adopting = (listener: ListenerRef, ...ids: string[]) =>
	ids.map((socketId) => ({ listener, socketId }));

const phases: { when: string; steps: number; allowed: HostMethod[] }[] = [
	{ when: "during its call", steps: 0, allowed: ["host/ws.open", "host/ws.close"] },
	{ when: "after its call, before the commit", steps: 1, allowed: [] },
	{
		when: "once committed",
		steps: 2,
		allowed: ["host/fetch", "host/changed", "host/ws.open", "host/ws.send", "host/ws.close"],
	},
	{ when: "once retired", steps: 3, allowed: [] },
];

describe("what a listener may do", () => {
	it.each(phases)("$when: $allowed", async ({ steps, allowed }) => {
		const f = fixture();
		const listener = ref(1);
		const { scope, answer } = await f.begin({ listener });
		const socket = await scope.ws.open(EVENTS);
		for (const step of [
			() => answer({ leaseMs: LEASE, listener }),
			() => f.decide(listener, "active"),
			() => f.decide(listener, "retired"),
		].slice(0, steps))
			step();
		for (const [method, use] of uses(scope, socket)) {
			f.requests.length = 0;
			if (allowed.includes(method)) {
				await use();
				expect(f.requests, method).toEqual([expect.objectContaining({ method, listener })]);
			} else {
				await expect(use(), method).rejects.toMatchObject(denied);
				expect(f.requests, method).toEqual([]);
			}
		}
	});
	it("outlives its call once the call has answered, and ends with it before that", async () => {
		const f = fixture();
		const kept = new AbortController();
		const first = await f.begin({ listener: ref(1) }, kept);
		first.answer({ leaseMs: LEASE, listener: ref(1) });
		kept.abort();
		f.decide(ref(1), "active");
		await expect(first.scope.committed).resolves.toBeUndefined();
		expect(first.scope.signal.aborted).toBe(false);

		const cancelled = new AbortController();
		const second = await f.begin({ listener: ref(2), predecessor: ref(1) }, cancelled);
		const opening = second.scope.ws.open(EVENTS);
		cancelled.abort();
		await expect(opening).rejects.toMatchObject(denied);
		await expect(second.scope.committed).rejects.toMatchObject(denied);
		expect(second.scope.signal.aborted).toBe(true);
		expect(code(() => second.answer({ leaseMs: LEASE, listener: ref(2) }))).toBe("TRANSIENT");
	});
	it("finishes an open that was under way when its call answered", async () => {
		const opened = Promise.withResolvers<{ socketId: string }>();
		const f = fixture((method) => (method === "host/ws.open" ? opened.promise : undefined));
		const { scope, answer } = await f.begin({ listener: ref(1) });
		const opening = scope.ws.open(EVENTS);
		answer({ leaseMs: LEASE, listener: ref(1) });
		opened.resolve({ socketId: "socket-1" });
		const socket = await opening;
		f.decide(ref(1), "active");
		await expect(socket.sendAck("envelope-1")).resolves.toBeUndefined();
	});
	it("never lends its authority to an ordinary call", async () => {
		const f = fixture();
		await f.listen(1);
		const context = createPluginContext({ plugin: "@example/channel" }, f.host);
		f.requests.length = 0;
		const socket = await context.ws.open(EVENTS);
		await socket.sendAck("envelope-1");
		await context.fetch(API);
		await context.changed();
		await socket.close();
		expect(f.requests).toHaveLength(5);
		for (const request of f.requests) expect(request).not.toHaveProperty("listener");
	});
});

describe("a listener's messages", () => {
	it("wait for the commit and then arrive in order", async () => {
		const f = fixture((method) => {
			if (method !== "host/ws.open") return undefined;
			f.message("socket-1", "during the open", ref(1));
			return { socketId: "socket-1" };
		});
		const { scope, answer } = await f.begin({ listener: ref(1) });
		const socket = await scope.ws.open(EVENTS);
		const seen: string[] = [];
		socket.subscribe((data) => seen.push(data));
		f.message("socket-1", "during the call", ref(1));
		answer({ leaseMs: LEASE, listener: ref(1) });
		f.message("socket-1", "after the answer", ref(1));
		expect(seen).toEqual([]);
		f.decide(ref(1), "active");
		f.message("socket-1", "live", ref(1));
		expect(seen).toEqual(["during the open", "during the call", "after the answer", "live"]);
	});
	it.each([
		["64 messages", Array.from({ length: 64 }, (_, index) => `${index}`), "one more"],
		["1 MiB", ["x".repeat(600_000)], "x".repeat(600_000)],
	])("may wait up to %s; one more ends the candidate", async (_bound, waiting, more) => {
		for (const overflow of [false, true]) {
			const f = fixture();
			const { scope, answer } = await f.begin({ listener: ref(1) });
			const socket = await scope.ws.open(EVENTS);
			const seen: string[] = [];
			socket.subscribe((data) => seen.push(data));
			for (const data of waiting) f.message(socket.id, data, ref(1));
			if (overflow) f.message(socket.id, more, ref(1));
			expect(scope.signal.aborted).toBe(overflow);
			const answered = code(() => answer({ leaseMs: LEASE, listener: ref(1) }));
			expect(answered).toBe(overflow ? "TRANSIENT" : undefined);
			f.decide(ref(1), overflow ? "refused" : "active");
			expect(seen).toEqual(overflow ? [] : waiting);
		}
	});
	it("reach their own listener alone, and unlabelled ones an ordinary call alone", async () => {
		const f = fixture((method) => {
			if (method === "host/ws.open") return { socketId: "shared" };
			if (method === "host/fetch") return { status: 200, headers: [], streamId: "shared" };
			return undefined;
		});
		const context = createPluginContext({ plugin: "@example/channel" }, f.host);
		const { scope, socket } = await f.listen(1);
		const ordinary = await context.ws.open(EVENTS);
		const seen: string[] = [];
		socket.subscribe((data) => seen.push(`listener: ${data}`));
		ordinary.subscribe((data) => seen.push(`call: ${data}`));
		f.message("shared", "one", ref(1));
		f.message("shared", "two");
		f.message("shared", "three", ref(2));
		expect(seen).toEqual(["listener: one", "call: two"]);

		const chunk = (text: string, listener?: ListenerRef): void =>
			f.host.notify({
				jsonrpc: "2.0",
				...(listener ? { listener } : {}),
				method: "host/stream.chunk",
				params: {
					streamId: "shared",
					sequence: 0,
					base64: Buffer.from(text).toString("base64url"),
					done: true,
				},
			});
		const own = await scope.fetch(API, { stream: true });
		const plain = await context.fetch(API, { stream: true });
		chunk("nobody", ref(2));
		chunk("listener", ref(1));
		chunk("call");
		expect(await own.text()).toBe("listener");
		expect(await plain.text()).toBe("call");
	});
});

describe("a listener's lease", () => {
	it("counts from the start of its call and nothing restarts it", async () => {
		vi.useFakeTimers();
		const f = fixture();
		const { scope, answer } = await f.begin({ listener: ref(1), leaseMs: 10_000 });
		await vi.advanceTimersByTimeAsync(2_000);
		answer({ leaseMs: 5_000, listener: ref(1) });
		await vi.advanceTimersByTimeAsync(1_000);
		f.decide(ref(1), "active");
		await vi.advanceTimersByTimeAsync(1_999);
		expect(scope.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(scope.signal.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("leaves no timer running once it ends early", async () => {
		vi.useFakeTimers();
		const f = fixture();
		await f.listen(1);
		await f.listen(2, { predecessor: ref(1) });
		expect(vi.getTimerCount()).toBe(1);
		f.host.close();
		expect(vi.getTimerCount()).toBe(0);
	});
	it("can run out before the answer or before the decision", async () => {
		vi.useFakeTimers();
		const f = fixture();
		const slow = await f.begin({ listener: ref(1), leaseMs: 1_000 });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(slow.scope.signal.aborted).toBe(true);
		expect(code(() => slow.answer({ leaseMs: 1_000, listener: ref(1) }))).toBe("TRANSIENT");

		const shortened = await f.begin({ listener: ref(2) });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(code(() => shortened.answer({ leaseMs: 1_000, listener: ref(2) }))).toBe("TRANSIENT");
		shortened.cancel();

		const undecided = await f.begin({ listener: ref(3), leaseMs: 2_000 });
		undecided.answer({ leaseMs: 2_000, listener: ref(3) });
		await vi.advanceTimersByTimeAsync(2_000);
		await expect(undecided.scope.committed).rejects.toMatchObject(denied);
		f.decide(ref(3), "active");
		await expect(undecided.scope.changed()).rejects.toMatchObject(denied);
	});
	it("ends the listener's work on time even when timers run late", async () => {
		const f = fixture();
		const { scope } = await f.listen(1);
		vi.spyOn(performance, "now").mockReturnValue(performance.now() + LEASE);
		f.requests.length = 0;
		await expect(scope.changed()).rejects.toMatchObject(denied);
		expect(f.requests).toEqual([]);
		expect(scope.signal.aborted).toBe(true);
	});
});

describe("an answer", () => {
	it.each([
		["a longer lease than asked for", { leaseMs: LEASE + 1 }],
		["another listener", { listener: ref(9) }],
		["a socket nobody asked about", { adoptSockets: adopting(ref(9), "socket-9") }],
		["an unknown member", { note: "text" }],
		["no lease", { leaseMs: null }],
	])("with %s is refused", async (_name, change) => {
		const f = fixture();
		const { scope, answer } = await f.begin({ listener: ref(1) });
		const result = { leaseMs: LEASE, listener: ref(1), ...change };
		expect(code(() => answer(result))).toBe("TRANSIENT");
		await expect(scope.changed()).rejects.toMatchObject(denied);
	});
	it("repeats the adopted sockets, all of them and in order", async () => {
		const f = fixture();
		const { scope } = await f.listen(1);
		await scope.ws.open(EVENTS);
		const adoptSockets = adopting(ref(1), "socket-1", "socket-2");
		const { answer } = await f.begin({ listener: ref(2), predecessor: ref(1), adoptSockets });
		for (const wrong of [undefined, adoptSockets.slice(1), [...adoptSockets].reverse()])
			expect(
				code(() =>
					answer({ leaseMs: LEASE, listener: ref(2), ...(wrong ? { adoptSockets: wrong } : {}) }),
				),
			).toBe("TRANSIENT");
		expect(code(() => answer({ leaseMs: LEASE, listener: ref(2), adoptSockets }))).toBeUndefined();
	});
	it("is given once", async () => {
		const f = fixture();
		const { answer } = await f.begin({ listener: ref(1) });
		answer({ leaseMs: LEASE, listener: ref(1) });
		expect(code(() => answer({ leaseMs: LEASE, listener: ref(1) }))).toBe("TRANSIENT");
	});
});

describe("a candidate", () => {
	it("needs a host that admits listeners", async () => {
		const host = memoryHost(() => null);
		const request = { leaseMs: LEASE, listener: ref(1) };
		const { signal } = new AbortController();
		await expect(beginListener(host, request, signal)).rejects.toMatchObject(
			refused("UNSUPPORTED"),
		);
		host.close();
	});
	it.each([
		["no listener", { listener: undefined }],
		["a lease that is too short", { leaseMs: 999 }],
		["a lease that is too long", { leaseMs: 600_001 }],
		["itself as predecessor", { predecessor: ref(1) }],
		["sockets without a predecessor", { adoptSockets: adopting(ref(9), "socket-1") }],
	])("with %s is malformed", async (_name, change) => {
		const f = fixture();
		await expect(f.begin({ listener: ref(1), ...change })).rejects.toMatchObject(
			refused("INVALID_INPUT"),
		);
	});
	it("is refused while another is pending, and changes nothing for the listeners there are", async () => {
		const f = fixture();
		const current = await f.listen(1);
		const pending = await f.begin({ listener: ref(2), predecessor: ref(1) });
		await expect(f.begin({ listener: ref(3), predecessor: ref(1) })).rejects.toMatchObject(
			refused("TRANSIENT"),
		);
		pending.answer({ leaseMs: LEASE, listener: ref(2) });
		await expect(f.begin({ listener: ref(4), predecessor: ref(1) })).rejects.toMatchObject(
			refused("TRANSIENT"),
		);
		expect(current.scope.signal.aborted).toBe(false);
		f.decide(ref(2), "active");
		await expect(pending.scope.committed).resolves.toBeUndefined();
		expect(current.scope.signal.aborted).toBe(true);
	});
	it("names the current listener, if there is one", async () => {
		const f = fixture();
		const orphan = f.begin({ listener: ref(2), predecessor: ref(1) });
		await expect(orphan).rejects.toMatchObject(refused("TRANSIENT"));
		const { scope } = await f.listen(1);
		for (const request of [{}, { predecessor: ref(9) }])
			await expect(
				f.begin({ listener: ref(2), ...request }),
				JSON.stringify(request),
			).rejects.toMatchObject(refused("TRANSIENT"));
		expect(scope.signal.aborted).toBe(false);
		await f.listen(2, { predecessor: ref(1) });
	});
	it("isn't started for a call that is already cancelled", async () => {
		const f = fixture();
		const call = new AbortController();
		call.abort();
		await expect(f.begin({ listener: ref(1) }, call)).rejects.toMatchObject(refused("TRANSIENT"));
		await f.listen(2);
	});
});

describe("a renewal", () => {
	it("takes over the listed sockets at the commit and not before", async () => {
		const f = fixture();
		const old = await f.listen(1);
		const left = await old.scope.ws.open(EVENTS);
		const seen: string[] = [];
		old.socket.subscribe((data) => seen.push(`old: ${data}`));
		const adoptSockets = adopting(ref(1), old.socket.id);
		const { scope, answer } = await f.begin({
			listener: ref(2),
			predecessor: ref(1),
			adoptSockets,
		});
		expect(scope.adopted.map(({ id }) => id)).toEqual([old.socket.id]);
		const moved = scope.adopted[0] as HostSocket;
		moved.subscribe((data) => seen.push(`new: ${data}`));
		f.requests.length = 0;
		await expect(moved.sendAck("envelope-1")).rejects.toMatchObject(denied);
		await expect(moved.close()).rejects.toMatchObject(denied);
		expect(f.requests).toEqual([]);
		f.message(old.socket.id, "one", ref(1));
		answer({ leaseMs: LEASE, listener: ref(2), adoptSockets });
		await old.socket.sendAck("envelope-1");
		expect(old.scope.signal.aborted).toBe(false);

		f.decide(ref(2), "active", [old.socket.id]);
		expect(old.scope.signal.aborted).toBe(true);
		f.requests.length = 0;
		f.message(old.socket.id, "two", ref(2));
		f.message(old.socket.id, "late", ref(1));
		expect(seen).toEqual(["old: one", "new: two"]);
		for (const [method, use] of [...uses(old.scope, old.socket), ...uses(old.scope, left)])
			await expect(use(), method).rejects.toMatchObject(denied);
		expect(f.requests).toEqual([]);
		await moved.sendAck("envelope-2");
		await moved.close();
		expect(f.requests).toEqual([
			{
				method: "host/ws.send",
				params: { socketId: old.socket.id, envelopeId: "envelope-2" },
				listener: ref(2),
			},
			{ method: "host/ws.close", params: { socketId: old.socket.id }, listener: ref(2) },
		]);
	});
	const failures: [string, (f: ListenerFixture, next: ListenerCandidate) => void][] = [
		["its call fails", (_f, next) => next.cancel()],
		[
			"the parent gives up on its call",
			(f) => {
				f.decide(ref(2), "refused");
			},
		],
		[
			"the parent refuses its answer",
			(f, next) => {
				next.answer({ leaseMs: LEASE, listener: ref(2) });
				f.decide(ref(2), "refused");
			},
		],
	];
	it.each(failures)(
		"leaves the old listener and its deadline alone when %s",
		async (_name, fail) => {
			vi.useFakeTimers();
			const f = fixture();
			const old = await f.listen(1);
			const seen: string[] = [];
			old.socket.subscribe((data) => seen.push(data));
			await vi.advanceTimersByTimeAsync(LEASE - 1_000);
			const next = await f.begin({ listener: ref(2), predecessor: ref(1) });
			fail(f, next);
			await expect(next.scope.committed).rejects.toMatchObject(denied);
			expect(next.scope.signal.aborted).toBe(true);
			f.message(old.socket.id, "still here", ref(1));
			await old.socket.sendAck("envelope-1");
			expect(seen).toEqual(["still here"]);
			const again = await f.begin({ listener: ref(3), predecessor: ref(1) });
			again.cancel();
			await vi.advanceTimersByTimeAsync(999);
			expect(old.scope.signal.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(old.scope.signal.aborted).toBe(true);
		},
	);
	const underWay: [string, (scope: ListenerScope, socket: HostSocket) => Promise<void>][] = [
		["an acknowledgement", (_scope, socket) => socket.sendAck("envelope-1")],
		["a change", (scope) => scope.changed()],
		["a close", (_scope, socket) => socket.close()],
	];
	it.each(underWay)("lets %s that is under way settle, but no fetch", async (_name, start) => {
		const gate = Promise.withResolvers<null>();
		const f = fixture((method) => {
			if (method === "host/ws.open") return undefined;
			return method === "host/fetch" ? new Promise(() => {}) : gate.promise;
		});
		const { scope, socket } = await f.listen(1);
		const settling = start(scope, socket);
		const fetching = expect(scope.fetch(API)).rejects.toMatchObject(denied);
		await f.listen(2, { predecessor: ref(1) });
		await fetching;
		gate.resolve(null);
		await expect(settling).resolves.toBeUndefined();
	});
	it("lets go of its predecessor once what that had sent has settled", async () => {
		const gate = Promise.withResolvers<null>();
		const f = fixture((method) => (method === "host/changed" ? gate.promise : undefined));
		const request = vi.spyOn(f.host, "request");
		const released = () => request.mock.calls.map(([, , options]) => options?.signal?.aborted);
		const { scope, socket } = await f.listen(1);
		const changing = scope.changed();
		await f.listen(2, { predecessor: ref(1), adoptSockets: adopting(ref(1), socket.id) });
		expect(released()).toEqual([false, false, false]);
		gate.resolve(null);
		await changing;
		await vi.waitFor(() => expect(released()).toEqual([true, true, false]));
	});
	it("takes over a socket whose open had run out of time here", async () => {
		vi.useFakeTimers();
		const late = Promise.withResolvers<{ socketId: string }>();
		let opens = 0;
		const f = fixture((method) =>
			method === "host/ws.open" && ++opens === 2 ? late.promise : undefined,
		);
		const { scope, socket } = await f.listen(1);
		const opening = expect(scope.ws.open(EVENTS)).rejects.toMatchObject({ code: "TIMEOUT" });
		await vi.advanceTimersByTimeAsync(30_000);
		await opening;
		late.resolve({ socketId: "late" });
		const adoptSockets = adopting(ref(1), socket.id, "late");
		const { adopted } = (await f.listen(2, { predecessor: ref(1), adoptSockets })).scope;
		expect(adopted.map(({ id }) => id)).toEqual([socket.id, "late"]);
		const seen: string[] = [];
		adopted[1]?.subscribe((data) => seen.push(data));
		f.message("late", "DYTEST", ref(2));
		expect(seen).toEqual(["DYTEST"]);
		f.requests.length = 0;
		await adopted[1]?.close();
		expect(f.requests).toEqual([
			{ method: "host/ws.close", params: { socketId: "late" }, listener: ref(2) },
		]);
	});
	it("takes over a socket that the parent refused to close", async () => {
		const f = fixture((method) => {
			if (method === "host/ws.close") throw new HostError("TOO_LARGE");
			return undefined;
		});
		const { socket } = await f.listen(1);
		await expect(socket.close()).rejects.toMatchObject({ code: "TOO_LARGE" });
		const adoptSockets = adopting(ref(1), socket.id);
		const { scope } = await f.listen(2, { predecessor: ref(1), adoptSockets });
		f.requests.length = 0;
		await scope.adopted[0]?.sendAck("envelope-1");
		expect(f.requests).toEqual([
			{
				method: "host/ws.send",
				params: { socketId: socket.id, envelopeId: "envelope-1" },
				listener: ref(2),
			},
		]);
	});
});

describe("the parent's decisions", () => {
	it("end a listener for good", async () => {
		const gate = Promise.withResolvers<null>();
		const f = fixture((method) => (method === "host/ws.send" ? gate.promise : undefined));
		const { scope, socket } = await f.listen(1);
		const acking = expect(socket.sendAck("envelope-1")).rejects.toMatchObject(denied);
		f.decide(ref(1), "retired");
		await acking;
		expect(scope.signal.aborted).toBe(true);
		await expect(scope.changed()).rejects.toMatchObject(denied);
		await expect(f.begin({ listener: ref(2), predecessor: ref(1) })).rejects.toMatchObject(
			refused("TRANSIENT"),
		);
		const next = await f.listen(3);
		expect(next.scope.signal.aborted).toBe(false);
		expect(scope.signal.aborted).toBe(true);
	});
	it("are each acknowledged once, also about a candidate that is gone", async () => {
		const f = fixture();
		const { scope, cancel } = await f.begin({ listener: ref(1) });
		cancel();
		const decisions = [f.decide(ref(1), "refused")];
		await expect(scope.committed).rejects.toMatchObject(denied);
		const next = await f.begin({ listener: ref(2) });
		next.answer({ leaseMs: LEASE, listener: ref(2) });
		decisions.push(f.decide(ref(2), "active"), f.decide(ref(2), "retired"));
		expect(f.acks).toEqual(decisions);
		expect(new Set(f.acks.map(({ ack }) => ack.controlId)).size).toBe(3);
	});
	it("are acknowledged from the start on a host that is followed", () => {
		const f = fixture();
		f.decide(ref(1), "refused");
		expect(f.acks).toEqual([]);
		followListeners(f.host);
		followListeners(f.host);
		const decision = f.decide(ref(2), "refused");
		expect(f.acks).toEqual([decision]);
		const closed = fixture();
		closed.host.close();
		expect(() => followListeners(closed.host)).not.toThrow();
	});
	const grant = { leaseMs: 1_000, listener: ref(2) };
	const unfollowed: [string, (f: ListenerFixture, next: ListenerCandidate) => unknown][] = [
		["comes before the answer", () => {}],
		[
			"names a socket the call didn't",
			(f, next) => {
				next.answer(grant);
				f.decide(ref(2), "active", ["socket-9"]);
			},
		],
		[
			"comes after too many messages",
			(f, next) => {
				next.answer(grant);
				for (let count = 0; count <= 64; count++) f.message("socket-2", "DYTEST", ref(2));
			},
		],
		[
			"comes after the lease has run out",
			async (_f, next) => {
				next.answer(grant);
				await vi.advanceTimersByTimeAsync(1_000);
			},
		],
		["comes after a refusal", (f) => f.decide(ref(2), "refused")],
	];
	it.each(unfollowed)("close the channel when a commit %s", async (_name, before) => {
		vi.useFakeTimers();
		const f = fixture();
		const { scope } = await f.listen(1);
		const next = await f.begin({ listener: ref(2), predecessor: ref(1), leaseMs: 1_000 });
		f.acks.length = 0;
		await before(f, next);
		f.decide(ref(2), "active");
		await expect(next.scope.committed).rejects.toMatchObject(denied);
		expect(scope.signal.aborted).toBe(true);
		expect(f.acks.filter(({ ack }) => ack.status === "active")).toEqual([]);
		await expect(f.host.request("host/changed", {})).rejects.toMatchObject(denied);
	});
});

it("ends the current and the pending listener with the channel", async () => {
	const f = fixture();
	const { scope } = await f.listen(1);
	const next = await f.begin({ listener: ref(2), predecessor: ref(1) });
	f.host.close();
	expect([scope.signal.aborted, next.scope.signal.aborted]).toEqual([true, true]);
	await expect(next.scope.committed).rejects.toMatchObject(denied);
});

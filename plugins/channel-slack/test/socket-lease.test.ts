import type { HostMethod } from "@draftyak/protocol/host-channel";
import type { ListenerDisposition, ListenerRef } from "@draftyak/protocol/listener-v1";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { createPluginContext } from "@draftyak/sdk/context";
import { memoryHost } from "@draftyak/sdk/host";
import { beginListener, type ListenerCandidate } from "@draftyak/sdk/listener";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSlackSocketLease, type SlackListenContext } from "../src/socket-lease.ts";

interface Gate {
	readonly promise: Promise<void>;
	release(): void;
}

function gate(): Gate {
	let release = (): void => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

async function flush(): Promise<void> {
	for (let at = 0; at < 32; at++) await Promise.resolve();
}

async function until(condition: () => boolean): Promise<void> {
	for (let at = 0; at < 128; at++) {
		if (condition()) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	expect(condition()).toBe(true);
}

const CONNECTION_URL = "wss://wss-primary.slack.com/link?ticket=DYTEST%2F%2B%3D";

function reply(body: unknown, status = 200, contentType = "application/json"): unknown {
	return {
		status,
		headers: [["content-type", contentType]],
		body: { base64: Buffer.from(JSON.stringify(body)).toString("base64url") },
	};
}

function event(envelopeId: string, eventId: string): string {
	return JSON.stringify({
		type: "events_api",
		envelope_id: envelopeId,
		payload: { event_id: eventId, event: { type: "message" } },
	});
}

interface Call {
	readonly method: HostMethod;
	readonly params: Record<string, unknown>;
	readonly listener: ListenerRef | undefined;
}
type Status = ListenerDisposition["status"];
/** One channel_listen call that the parent has sent. */
interface ListenCall {
	readonly listener: ListenerRef;
	readonly candidate: ListenerCandidate;
	readonly context: SlackListenContext;
	readonly adoptSockets: readonly { readonly listener: ListenerRef; readonly socketId: string }[];
}
const token = (value: number): string => Buffer.alloc(32, value).toString("base64url");

interface Fixture {
	readonly lease: ReturnType<typeof createSlackSocketLease>;
	readonly parent: ReturnType<typeof memoryHost>;
	readonly process: AbortController;
	readonly calls: Call[];
	readonly trace: string[];
	/** The sockets the parent holds, each with the listener it belongs to. */
	readonly sockets: Map<string, ListenerRef>;
	begin(leaseMs: number, signal: AbortSignal): Promise<ListenCall>;
	/** Runs the call to its answer, which the parent still has to decide about. */
	answer(leaseMs: number, call: ListenCall): Promise<Readonly<{ leaseMs: number }>>;
	decide(call: ListenCall, status: Status): void;
	/** A whole channel_listen call whose listener the parent admits. */
	listen(leaseMs: number, signal: AbortSignal): Promise<Readonly<{ leaseMs: number }>>;
	count(method: HostMethod): number;
	last(method: HostMethod): Call | undefined;
	setResponse(value: unknown): void;
	fail(method: HostMethod, times?: number): void;
	hold(method: HostMethod): { release(): void };
	notify(data: string, socketId?: string): void;
	dispose(): Promise<void>;
}

function fixture(): Fixture {
	const process = new AbortController();
	const calls: Call[] = [];
	const trace: string[] = [];
	const sockets = new Map<string, ListenerRef>();
	const held = new Map<HostMethod, Gate>();
	const ownedGates: Gate[] = [];
	const failures = new Map<HostMethod, number>();
	let response = reply({ ok: true, url: CONNECTION_URL });
	let socketNumber = 0;
	let listenerNumber = 0;
	let controlNumber = 100;
	let current: ListenCall | undefined;
	const handler: Parameters<typeof memoryHost>[0] = async (method, raw, _signal, listener) => {
		const params = raw as Record<string, unknown>;
		calls.push({ method, params, listener });
		trace.push(`${method}:start`);
		const pending = held.get(method);
		if (pending) await pending.promise;
		const remaining = failures.get(method) ?? 0;
		if (remaining > 0) {
			failures.set(method, remaining - 1);
			throw new Error("DYTEST host failure");
		}
		let result: unknown;
		switch (method) {
			case "host/fetch":
				result = response;
				break;
			case "host/ws.open":
				if (!listener) throw new Error("DYTEST socket without a listener");
				result = { socketId: `socket-${++socketNumber}` };
				sockets.set(`socket-${socketNumber}`, listener);
				break;
			case "host/ws.close":
				sockets.delete(String(params.socketId));
				result = null;
				break;
			case "host/ws.send":
			case "host/changed":
				result = null;
				break;
			default:
				throw new Error("DYTEST unexpected host method");
		}
		trace.push(`${method}:end`);
		return result;
	};
	const parent = memoryHost(handler, { listeners: { async acknowledge() {} } });
	const lease = createSlackSocketLease(parent, process.signal);
	const owned: Fixture = {
		lease,
		parent,
		process,
		calls,
		trace,
		sockets,
		async begin(leaseMs: number, signal: AbortSignal) {
			const listener: ListenerRef = { version: 1, id: token(++listenerNumber) };
			const predecessor = current?.candidate.scope.signal.aborted ? undefined : current?.listener;
			const adoptSockets = predecessor
				? [...sockets]
						.filter(([, owner]) => owner.id === predecessor.id)
						.map(([socketId]) => ({ listener: predecessor, socketId }))
				: [];
			const request = {
				leaseMs,
				listener,
				...(predecessor ? { predecessor } : {}),
				...(adoptSockets.length ? { adoptSockets } : {}),
			};
			const candidate = await beginListener(parent, request, signal);
			const context = createPluginContext(
				{ plugin: "slack-dytest" },
				parent,
				signal,
				undefined,
				candidate.scope,
			);
			return {
				listener,
				candidate,
				context: { signal, fetch: context.fetch, listener: candidate.scope },
				adoptSockets,
			};
		},
		async answer(leaseMs: number, { listener, candidate, context, adoptSockets }: ListenCall) {
			try {
				const result = await lease.listen(leaseMs, context);
				candidate.answer({
					...result,
					listener,
					...(adoptSockets.length ? { adoptSockets } : {}),
				});
				return result;
			} catch (error) {
				candidate.cancel();
				throw error;
			}
		},
		decide(call: ListenCall, status: Status) {
			const controlId = token(++controlNumber);
			const adoptedSocketIds = call.adoptSockets.map(({ socketId }) => socketId);
			if (status === "active") {
				current = call;
				for (const socketId of adoptedSocketIds) sockets.set(socketId, call.listener);
			}
			parent.notify({
				jsonrpc: "2.0",
				listener: call.listener,
				method: "host/listener.disposition",
				params:
					status === "active"
						? { controlId, status, ...(adoptedSocketIds.length ? { adoptedSocketIds } : {}) }
						: { controlId, status },
			});
		},
		async listen(leaseMs: number, signal: AbortSignal) {
			const call = await owned.begin(leaseMs, signal);
			const result = await owned.answer(leaseMs, call);
			owned.decide(call, "active");
			return result;
		},
		count(method: HostMethod) {
			return calls.filter((call) => call.method === method).length;
		},
		last(method: HostMethod) {
			return calls.filter((call) => call.method === method).at(-1);
		},
		setResponse(value: unknown) {
			response = value;
		},
		fail(method: HostMethod, times = 1) {
			failures.set(method, times);
		},
		hold(method: HostMethod) {
			const pending = gate();
			ownedGates.push(pending);
			held.set(method, pending);
			return {
				release() {
					if (held.get(method) === pending) held.delete(method);
					pending.release();
				},
			};
		},
		notify(data: string, socketId = `socket-${socketNumber}`) {
			const listener = sockets.get(socketId) ?? current?.listener;
			parent.notify({
				jsonrpc: "2.0",
				...(listener ? { listener } : {}),
				method: "host/ws.message",
				params: { socketId, data },
			});
		},
		async dispose() {
			for (const pending of ownedGates) pending.release();
			held.clear();
			try {
				await lease.close();
			} finally {
				parent.close();
			}
		},
	};
	fixtures.push(owned);
	return owned;
}

const fixtures: Fixture[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
});

afterEach(async () => {
	try {
		for (const owned of fixtures) await owned.dispose();
	} finally {
		fixtures.length = 0;
		vi.useRealTimers();
	}
});

describe("Slack socket lease over the SDK memory host", () => {
	it("uses the fixed credential-free handshake and forwards the returned WSS URL", async () => {
		const owned = fixture();
		const caller = new AbortController();
		const result = await owned.listen(10_000, caller.signal);
		expect(result).toEqual({ leaseMs: 10_000 });
		expect(Object.isFrozen(result)).toBe(true);
		expect(owned.count("host/fetch")).toBe(1);
		expect(owned.last("host/fetch")?.params).toMatchObject({
			method: "POST",
			url: "https://slack.com/api/apps.connections.open",
		});
		const fetch = owned.last("host/fetch")?.params;
		for (const key of ["body", "sendTicket", "saveAs", "lookupPermit"])
			expect(fetch).not.toHaveProperty(key);
		expect(fetch?.headers).toEqual([]);
		expect(owned.last("host/ws.open")?.params).toEqual({ url: CONNECTION_URL });
		expect(owned.count("host/changed")).toBe(0);
		expect(owned.process.signal.aborted).toBe(false);
	});

	it.each(["wss://slack.com/link", "wss://edge.slack.com:443/socket?ticket=DYTEST"])(
		"accepts the retained Slack WSS host/default-port tuple %s",
		async (url) => {
			const owned = fixture();
			owned.setResponse(reply({ ok: true, url, connection_info: { app_id: "DYTEST" } }));
			await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
				leaseMs: 1000,
			});
			expect(owned.count("host/ws.open")).toBe(1);
		},
	);

	it("refuses a non-Slack WSS handshake before issuing ws.open", async () => {
		const owned = fixture();
		owned.setResponse(reply({ ok: true, url: "wss://example.invalid/link?ticket=DYTEST" }));
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_INVALID$/,
		);
		expect(owned.count("host/ws.open")).toBe(0);
		expect(owned.count("host/changed")).toBe(0);
	});

	it.each([
		"https://slack.com/link",
		"ws://slack.com/link",
		"wss://slack.com.example.invalid/link",
		"wss://notslack.com/link",
		"wss://DYTEST@slack.com/link",
		"wss://slack.com:444/link",
		"wss://slack.com/link#fragment",
		"",
		`wss://slack.com/link?${"x".repeat(8192)}`,
	])("refuses an unsupported returned socket URL %s", async (url) => {
		const owned = fixture();
		owned.setResponse(reply({ ok: true, url }));
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_INVALID$/,
		);
		expect(owned.count("host/ws.open")).toBe(0);
	});

	it.each([
		{ body: { ok: false, error: "DYTEST refused" }, status: 200, media: "application/json" },
		{ body: { ok: true }, status: 200, media: "application/json" },
		{ body: { ok: true, url: CONNECTION_URL }, status: 503, media: "application/json" },
		{ body: { ok: true, url: CONNECTION_URL }, status: 200, media: "text/plain" },
	])(
		"refuses malformed or unsuccessful handshake data without opening a socket",
		async ({ body, status, media }) => {
			const owned = fixture();
			owned.setResponse(reply(body, status, media));
			await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
				/^SLACK_LEASE_INVALID$/,
			);
			expect(owned.count("host/ws.open")).toBe(0);
		},
	);

	it("does not mistake an opaque response body reference for handshake bytes", async () => {
		const owned = fixture();
		owned.setResponse({
			status: 200,
			headers: [["content-type", "application/json"]],
			body: { ref: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
		});
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_INVALID$/,
		);
		expect(owned.count("host/ws.open")).toBe(0);
	});

	it("refuses malformed JSON and UTF-8 through the real SDK response body", async () => {
		for (const bytes of [Buffer.from("{"), Buffer.from([0xc3, 0x28])]) {
			const owned = fixture();
			owned.setResponse({
				status: 200,
				headers: [["content-type", "application/json"]],
				body: { base64: bytes.toString("base64url") },
			});
			await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
				/^SLACK_LEASE_INVALID$/,
			);
			expect(owned.count("host/ws.open")).toBe(0);
		}
	});

	it("bounds an unexpected streamed handshake by the existing inline byte ceiling", async () => {
		const owned = fixture();
		owned.setResponse({
			status: 200,
			headers: [["content-type", "application/json"]],
			streamId: "handshake-stream",
		});
		const opening = owned.listen(1000, new AbortController().signal);
		const refused = expect(opening).rejects.toThrow(/^SLACK_LEASE_INVALID$/);
		await until(() => owned.count("host/fetch") === 1);
		await flush();
		const bytes = Buffer.from(
			`${" ".repeat(MAX_INLINE_BYTES)}{"ok":true,"url":"${CONNECTION_URL}"}`,
		);
		for (const [sequence, body] of [
			bytes.subarray(0, MAX_INLINE_BYTES),
			bytes.subarray(MAX_INLINE_BYTES),
		].entries()) {
			owned.parent.notify({
				jsonrpc: "2.0",
				method: "host/stream.chunk",
				params: {
					streamId: "handshake-stream",
					sequence,
					base64: body.toString("base64url"),
					done: sequence === 1,
				},
			});
		}
		await refused;
		expect(owned.count("host/ws.open")).toBe(0);
	});

	it.each([0, 999, 600_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		"refuses invalid lease duration %s before host work",
		async (duration) => {
			const owned = fixture();
			const { context } = await owned.begin(1000, new AbortController().signal);
			await expect(owned.lease.listen(duration, context)).rejects.toThrow(/^SLACK_LEASE_INVALID$/);
			expect(owned.calls).toEqual([]);
		},
	);

	it("accepts the existing maximum lease without extending a request timeout", async () => {
		const owned = fixture();
		await expect(owned.listen(600_000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 600_000,
		});
		expect(owned.count("host/fetch")).toBe(1);
		expect(owned.count("host/ws.open")).toBe(1);
	});

	it("refuses a caller already cancelled without issuing the handshake", async () => {
		const owned = fixture();
		const caller = new AbortController();
		const { context } = await owned.begin(1000, caller.signal);
		caller.abort(new Error("DYTEST private reason"));
		await expect(owned.lease.listen(1000, context)).rejects.toThrow(/^SLACK_LEASE_ABORTED$/);
		expect(owned.calls).toEqual([]);
	});

	it("rejects opening cancellation promptly and leaves the late socket to the parent", async () => {
		const owned = fixture();
		const blocked = owned.hold("host/ws.open");
		const caller = new AbortController();
		const opening = owned.listen(10_000, caller.signal);
		const refused = expect(opening).rejects.toThrow(/^SLACK_LEASE_ABORTED$/);
		await until(() => owned.count("host/ws.open") === 1);
		caller.abort();
		await refused;
		blocked.release();
		await flush();
		expect(owned.count("host/ws.close")).toBe(0);
		expect(owned.count("host/changed")).toBe(0);
		expect(owned.process.signal.aborted).toBe(false);
		await flush();
		await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 1000,
		});
	});

	it("keeps a cancelled opening tracked while its handshake settles, without adopting its URL", async () => {
		const owned = fixture();
		const blocked = owned.hold("host/fetch");
		const caller = new AbortController();
		const opening = owned.listen(10_000, caller.signal);
		const refused = expect(opening).rejects.toThrow(/^SLACK_LEASE_ABORTED$/);
		await until(() => owned.count("host/fetch") === 1);
		caller.abort();
		await refused;
		blocked.release();
		await flush();
		expect(owned.count("host/ws.open")).toBe(0);
		expect(owned.count("host/changed")).toBe(0);
	});

	it("rejects a parallel opening and a new listen while owned close is pending", async () => {
		const owned = fixture();
		const openGate = owned.hold("host/ws.open");
		const call = await owned.begin(10_000, new AbortController().signal);
		const first = owned.answer(10_000, call);
		await until(() => owned.count("host/ws.open") === 1);
		await expect(owned.lease.listen(1000, call.context)).rejects.toThrow(/^SLACK_LEASE_FAILED$/);
		openGate.release();
		await first;
		owned.decide(call, "active");
		const closeGate = owned.hold("host/ws.close");
		owned.notify(JSON.stringify({ type: "disconnect" }));
		await until(() => owned.count("host/ws.close") === 1);
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_FAILED$/,
		);
		closeGate.release();
		await flush();
		await vi.advanceTimersByTimeAsync(1000);
		await until(() => owned.count("host/ws.open") === 2);
		await flush();
		await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 1000,
		});
		expect(owned.count("host/ws.open")).toBe(2);
	});

	it("detaches the opening caller signal at commit while the live lease still ACKs and notifies", async () => {
		const owned = fixture();
		const caller = new AbortController();
		await owned.listen(10_000, caller.signal);
		caller.abort();
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		expect(owned.last("host/ws.send")?.params).toEqual({
			socketId: "socket-1",
			envelopeId: "envelope-1",
		});
		expect(owned.count("host/ws.close")).toBe(0);
		expect(owned.process.signal.aborted).toBe(false);
	});

	it("keeps one connection through more messages than the SDK holds unread", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		for (let number = 1; number <= 70; number++) {
			owned.notify(event(`envelope-${number}`, `event-${number}`));
			await until(() => owned.count("host/changed") === number);
		}
		expect(owned.count("host/ws.send")).toBe(70);
		expect(owned.count("host/ws.open")).toBe(1);
		expect(owned.count("host/ws.close")).toBe(0);
	});

	it("uses the delivered processor's ACK-before-notify and event-ID deduplication", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/ws.send") === 1);
		expect(owned.count("host/changed")).toBe(0);
		blockedAck.release();
		await until(() => owned.count("host/changed") === 1);
		owned.notify(event("envelope-2", "event-1"));
		await until(() => owned.count("host/ws.send") === 2);
		await flush();
		expect(owned.count("host/changed")).toBe(1);
		expect(owned.trace.indexOf("host/ws.send:end")).toBeLessThan(
			owned.trace.indexOf("host/changed:start"),
		);
	});

	it("renews only on an explicit live listen without opening a second socket", async () => {
		const owned = fixture();
		await owned.listen(1000, new AbortController().signal);
		await vi.advanceTimersByTimeAsync(500);
		const renewedCaller = new AbortController();
		await expect(owned.listen(2000, renewedCaller.signal)).resolves.toEqual({
			leaseMs: 2000,
		});
		renewedCaller.abort();
		await vi.advanceTimersByTimeAsync(1999);
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		await vi.advanceTimersByTimeAsync(1);
		owned.notify(event("envelope-2", "event-2"));
		await flush();
		expect(owned.count("host/ws.send")).toBe(1);
		expect(owned.count("host/fetch")).toBe(1);
		expect(owned.count("host/ws.open")).toBe(1);
	});

	it("finishes a message under the listener that took over from the one it came with", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/ws.send") === 1);
		owned.notify(event("envelope-2", "event-2"));
		await owned.listen(10_000, new AbortController().signal);
		owned.notify(event("envelope-3", "event-3"));
		blockedAck.release();
		await until(() => owned.count("host/changed") === 3);
		const [first, second] = [1, 2].map((value) => ({ version: 1, id: token(value) }));
		const listeners = (method: HostMethod) =>
			owned.calls.filter((call) => call.method === method).map(({ listener }) => listener);
		expect(listeners("host/ws.send")).toEqual([first, second, second]);
		expect(listeners("host/changed")).toEqual([second, second, second]);
		expect(owned.count("host/ws.open")).toBe(1);
		expect(owned.count("host/ws.close")).toBe(0);
	});

	it("goes on under the old listener when the parent refuses a renewal", async () => {
		const owned = fixture();
		await owned.listen(2000, new AbortController().signal);
		const renewal = await owned.begin(10_000, new AbortController().signal);
		await owned.answer(10_000, renewal);
		owned.decide(renewal, "refused");
		await flush();
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		expect(owned.last("host/ws.send")?.listener).toEqual({ version: 1, id: token(1) });
		await vi.advanceTimersByTimeAsync(2000);
		owned.notify(event("envelope-2", "event-2"));
		await flush();
		expect(owned.count("host/ws.send")).toBe(1);
	});

	it.each([
		{ status: "active" as const, opened: 1 },
		{ status: "refused" as const, opened: 2 },
	])(
		"waits for the $status decision when the old listener ends during a renewal",
		async ({ status, opened }) => {
			const owned = fixture();
			await owned.listen(1000, new AbortController().signal);
			await vi.advanceTimersByTimeAsync(900);
			const renewal = await owned.begin(10_000, new AbortController().signal);
			await owned.answer(10_000, renewal);
			await vi.advanceTimersByTimeAsync(100);
			owned.decide(renewal, status);
			await flush();
			if (status === "active") {
				owned.notify(event("envelope-1", "event-1"));
				await until(() => owned.count("host/changed") === 1);
			}
			await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
				leaseMs: 1000,
			});
			expect(owned.count("host/ws.open")).toBe(opened);
		},
	);

	it("starts anew once the parent no longer holds its socket", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		owned.sockets.clear();
		await expect(owned.listen(10_000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_FAILED$/,
		);
		await flush();
		await owned.listen(10_000, new AbortController().signal);
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		expect(owned.last("host/ws.send")?.params).toEqual({
			socketId: "socket-2",
			envelopeId: "envelope-1",
		});
	});

	it("closes an adopted socket that it has given up and reconnects under the new listener", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		const renewal = await owned.begin(10_000, new AbortController().signal);
		await owned.answer(10_000, renewal);
		owned.fail("host/ws.close");
		owned.notify(JSON.stringify({ type: "disconnect" }));
		await until(() => owned.count("host/ws.close") === 1);
		owned.decide(renewal, "active");
		await until(() => owned.count("host/ws.close") === 2);
		expect(owned.last("host/ws.close")).toMatchObject({
			params: { socketId: "socket-1" },
			listener: renewal.listener,
		});
		await vi.advanceTimersByTimeAsync(1000);
		await until(() => owned.count("host/ws.open") === 2);
		await flush();
		expect(owned.last("host/fetch")?.listener).toEqual(renewal.listener);
		expect([...owned.sockets]).toEqual([["socket-2", renewal.listener]]);
	});

	it("expires by monotonic elapsed time despite a wall-clock jump and can start a new lease", async () => {
		const owned = fixture();
		await owned.listen(1000, new AbortController().signal);
		vi.setSystemTime(Date.now() + 86_400_000);
		await vi.advanceTimersByTimeAsync(999);
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		await vi.advanceTimersByTimeAsync(1);
		owned.notify(event("envelope-2", "event-2"));
		await flush();
		expect(owned.count("host/ws.send")).toBe(1);
		// The parent ends the listener at the same time and closes what belongs to it.
		expect(owned.count("host/ws.close")).toBe(0);
		await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 1000,
		});
		expect(owned.count("host/ws.open")).toBe(2);
	});

	it("fences callbacks and waits for owned close before it ends", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		owned.notify(event("envelope-1", "event-1"));
		await until(() => owned.count("host/changed") === 1);
		const blocked = owned.hold("host/ws.close");
		let ended = false;
		const closing = owned.lease.close().then(() => {
			ended = true;
		});
		await until(() => owned.count("host/ws.close") === 1);
		owned.notify(event("late-envelope", "late-event"));
		await flush();
		expect(owned.count("host/ws.send")).toBe(1);
		expect(owned.count("host/changed")).toBe(1);
		expect(ended).toBe(false);
		blocked.release();
		await closing;
		await owned.lease.close();
		expect(owned.count("host/ws.close")).toBe(1);
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_ABORTED$/,
		);
		owned.parent.close();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("close during opening commits nothing and leaves the late socket to the parent", async () => {
		const owned = fixture();
		const blocked = owned.hold("host/ws.open");
		const listening = owned.listen(10_000, new AbortController().signal);
		const refused = expect(listening).rejects.toThrow(/^SLACK_LEASE_ABORTED$/);
		await until(() => owned.count("host/ws.open") === 1);
		const closing = owned.lease.close();
		await refused;
		blocked.release();
		await closing;
		expect(owned.count("host/ws.close")).toBe(0);
		expect(owned.count("host/changed")).toBe(0);
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_ABORTED$/,
		);
	});

	it("ignores hello and reconnects only after disconnect with the fixed delay", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		owned.notify(JSON.stringify({ type: "hello" }));
		await flush();
		expect(owned.count("host/ws.send")).toBe(0);
		expect(owned.count("host/ws.open")).toBe(1);
		owned.notify(JSON.stringify({ type: "disconnect" }));
		await until(() => owned.count("host/ws.close") === 1);
		await vi.advanceTimersByTimeAsync(999);
		expect(owned.count("host/ws.open")).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		await until(() => owned.count("host/ws.open") === 2);
		expect(owned.count("host/fetch")).toBe(2);
	});

	it("ACKs an enveloped disconnect before closing its socket", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		owned.notify(JSON.stringify({ type: "disconnect", envelope_id: "disconnect-1" }));
		await until(() => owned.count("host/ws.send") === 1);
		expect(owned.count("host/ws.close")).toBe(0);
		blockedAck.release();
		await until(() => owned.count("host/ws.close") === 1);
		expect(owned.trace.indexOf("host/ws.send:end")).toBeLessThan(
			owned.trace.indexOf("host/ws.close:start"),
		);
		expect(owned.count("host/changed")).toBe(0);
	});

	it("limits reconnects per lease and requires an explicit listen after exhaustion", async () => {
		const owned = fixture();
		await owned.listen(60_000, new AbortController().signal);
		for (let retry = 0; retry < 3; retry++) {
			owned.notify(JSON.stringify({ type: "disconnect" }));
			await until(() => owned.count("host/ws.close") === retry + 1);
			await vi.advanceTimersByTimeAsync(1000);
			await until(() => owned.count("host/ws.open") === retry + 2);
		}
		owned.notify(JSON.stringify({ type: "disconnect" }));
		await until(() => owned.count("host/ws.close") === 4);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(owned.count("host/ws.open")).toBe(4);
		await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 1000,
		});
		expect(owned.count("host/ws.open")).toBe(5);
	});

	it("does not extend the original lease deadline while reconnecting", async () => {
		const owned = fixture();
		await owned.listen(1500, new AbortController().signal);
		await vi.advanceTimersByTimeAsync(1000);
		owned.notify(JSON.stringify({ type: "disconnect" }));
		await until(() => owned.count("host/ws.close") === 1);
		await vi.advanceTimersByTimeAsync(500);
		await vi.advanceTimersByTimeAsync(1000);
		expect(owned.count("host/ws.open")).toBe(1);
		expect(owned.count("host/fetch")).toBe(1);
		await expect(owned.listen(1000, new AbortController().signal)).resolves.toEqual({
			leaseMs: 1000,
		});
	});

	it("accepts sixteen combined in-flight and queued messages without dropping their hints", async () => {
		const owned = fixture();
		await owned.listen(60_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		owned.notify(event("envelope-0", "event-0"));
		await until(() => owned.count("host/ws.send") === 1);
		for (let at = 1; at < 16; at++) owned.notify(event(`envelope-${at}`, `event-${at}`));
		blockedAck.release();
		await until(() => owned.count("host/changed") === 16);
		expect(owned.count("host/ws.send")).toBe(16);
		expect(owned.count("host/ws.close")).toBe(0);
	});

	it("bounds queued plus in-flight notifications and never notifies after disposal", async () => {
		const owned = fixture();
		await owned.listen(60_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		owned.notify(event("envelope-0", "event-0"));
		await until(() => owned.count("host/ws.send") === 1);
		for (let at = 1; at < 17; at++) owned.notify(event(`envelope-${at}`, `event-${at}`));
		await flush();
		blockedAck.release();
		await until(() => owned.count("host/ws.close") === 1);
		expect(owned.count("host/changed")).toBe(0);
		expect(owned.count("host/ws.send")).toBe(1);
		await owned.lease.close();
		owned.parent.close();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds total pending notification bytes independently of the message-count ceiling", async () => {
		const owned = fixture();
		await owned.listen(60_000, new AbortController().signal);
		const blockedAck = owned.hold("host/ws.send");
		const large = (at: number) =>
			JSON.stringify({
				type: "events_api",
				envelope_id: `envelope-${at}`,
				payload: {
					event_id: `event-${at}`,
					event: { type: "message" },
					ignored: "x".repeat(270_000),
				},
			});
		owned.notify(large(0));
		await until(() => owned.count("host/ws.send") === 1);
		for (let at = 1; at < 4; at++) owned.notify(large(at));
		await flush();
		blockedAck.release();
		await until(() => owned.count("host/ws.close") === 1);
		expect(owned.count("host/changed")).toBe(0);
		expect(owned.count("host/ws.send")).toBe(1);
	});

	it("maps a handshake host failure to the fixed safe error without passing through its cause", async () => {
		const owned = fixture();
		owned.fail("host/fetch");
		const result = owned.listen(1000, new AbortController().signal);
		await expect(result).rejects.toThrow(/^SLACK_LEASE_FAILED$/);
		await expect(result).rejects.not.toHaveProperty("cause");
		expect(owned.count("host/ws.open")).toBe(0);
	});

	it("treats process cancellation as terminal without creating another lease", async () => {
		const owned = fixture();
		await owned.listen(10_000, new AbortController().signal);
		owned.process.abort();
		await flush();
		owned.notify(event("late-envelope", "late-event"));
		await flush();
		expect(owned.count("host/changed")).toBe(0);
		expect(owned.count("host/ws.send")).toBe(0);
		await expect(owned.listen(1000, new AbortController().signal)).rejects.toThrow(
			/^SLACK_LEASE_ABORTED$/,
		);
		await owned.lease.close();
		expect(owned.process.signal.aborted).toBe(true);
	});
});

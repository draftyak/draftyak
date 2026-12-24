import { createFake } from "@draftyak/fakes";
import { CHANNEL_V1 } from "@draftyak/protocol/channel-v1";
import type { HostMethod, HostMethods, HostNotification } from "@draftyak/protocol/host-channel";
import {
	type ListenerAck,
	type ListenerDisposition,
	ListenerListenRequest,
	ListenerListenResult,
	type ListenerRef,
} from "@draftyak/protocol/listener-v1";
import type { PluginManifestV1 } from "@draftyak/protocol/manifest";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import {
	type ChannelListenContext,
	type ChannelPluginDefinition,
	createPluginContext,
	defineChannelPlugin,
	type HostError,
	type HostRequestOptions,
	type PluginContext,
	PluginError,
} from "@draftyak/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockHost } from "../src/host.ts";
import { createMockHub } from "../src/mock-hub.ts";
import { createMockSocketUpstream } from "../src/mock-socket-upstream.ts";
import { toolFixture } from "./fixtures/tool/plugin.ts";

const EVENTS = "wss://wss-primary.slack.com/DYTEST";
const HISTORY = "https://slack.com/api/conversations.history";
const SEND = "https://slack.com/api/chat.postMessage";
const LEASE = 600_000;
const denied = { code: "DENIED" };
const refused = { code: "LISTENER_REFUSED" };
const manifest: PluginManifestV1 = {
	id: "@example/listening",
	version: "1.0.0",
	sdk: "1.0.0",
	kind: "channel",
	contract: { extension: CHANNEL_V1, version: 1 },
	isolation: "standard",
	auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["slack.content"],
	egress: { profile: "slack-v1" },
	send: { render: "slack-postmessage" },
	license: "MIT",
};
type Reply = Record<string, unknown>;
type Answer = (request: ListenerListenRequest) => Reply | Promise<Reply>;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});
// The parent's clock then moves only when a test moves it.
const holdClock = () => vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
const ref = (value: number): ListenerRef => ({
	version: 1,
	id: Buffer.alloc(32, value).toString("base64url"),
});
/** What a plugin answers once its listener is set up. */
const granted = (request: ListenerListenRequest, leaseMs = request.leaseMs): Reply => {
	const { listener, adoptSockets } = request;
	return { structuredContent: { leaseMs, listener, ...(adoptSockets ? { adoptSockets } : {}) } };
};

type HttpAnswer = () => Response | Promise<Response>;
function provider(answer: HttpAnswer = () => Response.json({ ok: true })) {
	const connections: { readonly onData: (data: string) => void; closes: number }[] = [];
	const acks: string[] = [];
	const gates = { open: Promise.resolve(), ack: Promise.resolve(), close: Promise.resolve() };
	const http = createFake({ fetch: answer }, { host: "slack.com" });
	const sockets = createMockSocketUpstream(http, {
		url: EVENTS,
		async open({ onData }) {
			const connection = { onData, closes: 0 };
			const closed = Promise.withResolvers<void>();
			connections.push(connection);
			await gates.open;
			return {
				async ack(envelopeId) {
					acks.push(envelopeId);
					await gates.ack;
				},
				async close() {
					connection.closes++;
					await gates.close;
					closed.resolve();
				},
				closed: closed.promise,
			};
		},
	});
	return {
		upstreams: [http],
		socketUpstreams: [sockets],
		connections,
		acks,
		closes: () => connections.map(({ closes }) => closes),
		/** Leaves the provider's side of it unfinished until the returned function is called. */
		hold(gate: keyof typeof gates): (error?: Error) => void {
			const held = Promise.withResolvers<void>();
			const release = (error?: Error): void => {
				gates[gate] = Promise.resolve();
				if (error) held.reject(error);
				else held.resolve();
			};
			gates[gate] = held.promise;
			cleanups.unshift(() => release());
			return release;
		},
	};
}

/** The parent alone. The test answers for the child, which acknowledges every decision at once. */
function parent(
	options: { readonly answer?: HttpAnswer; readonly entropy?: () => Uint8Array } = {},
) {
	const backend = provider(options.answer);
	const { upstreams, socketUpstreams } = backend;
	const bridge = createMockHost(
		{ manifest, instance: "01ARZ3NDEKTSV4RRFFQ69G5FAV", upstreams, socketUpstreams },
		{ entropy: options.entropy },
	);
	const { host } = bridge;
	cleanups.push(async () => {
		host.close();
		await bridge.settled();
	});
	const child = { acknowledges: (_status: ListenerDisposition["status"]): boolean => true };
	const sent: ListenerListenRequest[] = [];
	const decided: { readonly listener: ListenerRef; readonly params: ListenerDisposition }[] = [];
	const chunks: HostNotification[] = [];
	const acknowledge = async (listener: ListenerRef, ack: ListenerAck): Promise<void> => {
		await host.listeners?.acknowledge(listener, { controlId: ack.controlId, status: ack.status });
	};
	host.subscribe((notification) => {
		if (notification.method === "host/stream.chunk") chunks.push(notification);
		if (notification.method !== "host/listener.disposition") return;
		const { listener, params } = notification;
		decided.push({ listener, params });
		if (child.acknowledges(params.status)) void acknowledge(listener, params);
	});
	const request = <M extends HostMethod>(
		method: M,
		params: HostMethods[M]["params"],
		listener?: ListenerRef,
	): Promise<HostMethods[M]["result"]> => host.request(method, params, listener && { listener });
	/** The listener the last call was sent for, whatever became of it. */
	const candidate = (): ListenerRef => {
		const listener = sent.at(-1)?.listener;
		if (!listener) throw new Error("DYTEST no call was sent");
		return listener;
	};
	return {
		backend,
		bridge,
		host,
		child,
		sent,
		decided,
		chunks,
		acknowledge,
		request,
		candidate,
		async listen(
			leaseMs: number,
			answer: Answer = (asked) => granted(asked),
			queued: () => Promise<unknown> = async () => {},
		): Promise<ListenerRef> {
			await bridge.lookup(() =>
				bridge.listen(async (prepare) => {
					await queued();
					const asked = ListenerListenRequest.parse(prepare({ leaseMs }));
					sent.push(asked);
					return await answer(asked);
				}),
			);
			return candidate();
		},
		async open(listener?: ListenerRef): Promise<string> {
			return (await request("host/ws.open", { url: EVENTS }, listener)).socketId;
		},
		close: (socketId: string, listener?: ListenerRef) =>
			request("host/ws.close", { socketId }, listener),
		ack: (socketId: string, listener?: ListenerRef) =>
			request("host/ws.send", { socketId, envelopeId: "DYTEST" }, listener),
		read: (listener?: ListenerRef) =>
			request("host/fetch", { method: "GET", url: HISTORY, headers: [] }, listener),
		changed: (listener?: ListenerRef) => request("host/changed", {}, listener),
		statuses: () => decided.map(({ params }) => params.status),
		reasons: () => host.denials.map(({ reason }) => reason),
	};
}

describe("a lease", () => {
	it("counts from the moment its call was sent", async () => {
		holdClock();
		const f = parent();
		const listener = await f.listen(
			1_000,
			async (request) => {
				await vi.advanceTimersByTimeAsync(999);
				return granted(request);
			},
			() => vi.advanceTimersByTimeAsync(5_000),
		);
		expect(await f.changed(listener)).toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		// By its own timer: the next request would end an overdue listener too.
		expect(f.statuses()).toEqual(["active", "retired"]);
		await expect(f.changed(listener)).rejects.toMatchObject(denied);
		expect(f.reasons()).toEqual(["LISTENER_ENDED"]);
	});
	it("commits nothing once setup has spent it", async () => {
		holdClock();
		const f = parent();
		const listening = f.listen(1_000, async (request) => {
			await vi.advanceTimersByTimeAsync(1_000);
			return granted(request);
		});
		await expect(listening).rejects.toMatchObject(refused);
		await expect(f.changed(f.candidate())).rejects.toMatchObject(denied);
		expect(f.statuses()).toEqual(["refused"]);
	});
	it("lasts as long as was granted and then closes the listener's sockets", async () => {
		holdClock();
		const f = parent();
		const listener = await f.listen(5_000, async (request) => {
			await f.open(request.listener);
			return granted(request, 2_000);
		});
		await f.open(listener);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(f.backend.closes()).toEqual([0, 0]);
		await vi.advanceTimersByTimeAsync(1);
		expect(f.backend.closes()).toEqual([1, 1]);
	});
	it("runs out on time even when the parent's timer runs late", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		vi.spyOn(performance, "now").mockReturnValue(performance.now() + LEASE);
		await expect(f.changed(listener)).rejects.toMatchObject(denied);
		expect(f.reasons()).toEqual(["LISTENER_ENDED"]);
		expect(f.statuses()).toEqual(["active", "retired"]);
	});
	it("can't be renewed once it has run out, even when the parent's timer runs late", async () => {
		const f = parent();
		await f.open(await f.listen(1_000));
		const renewing = f.listen(LEASE, (request) => {
			vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1_000);
			return granted(request);
		});
		await expect(renewing).rejects.toMatchObject(refused);
		expect(f.backend.closes()).toEqual([1]);
		expect(f.statuses()).toEqual(["active", "retired", "refused"]);
	});
	it.each([
		["finishes", undefined],
		["fails", new Error("DYTEST")],
	])(
		"bounds an acknowledgement, also after a renewal and when it %s later",
		async (_end, error) => {
			holdClock();
			const f = parent();
			const first = await f.listen(10_000, async (request) => {
				await vi.advanceTimersByTimeAsync(1_000);
				return granted(request);
			});
			const socketId = await f.open(first);
			const release = f.backend.hold("ack");
			let outcome = "pending";
			f.ack(socketId, first).then(
				() => {
					outcome = "acknowledged";
				},
				(error: HostError) => {
					outcome = error.code;
				},
			);
			await vi.advanceTimersByTimeAsync(3_000);
			const second = await f.listen(LEASE);
			await vi.advanceTimersByTimeAsync(5_999);
			expect(outcome).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toBe("TIMEOUT");
			// The socket isn't its listener's any more, so it goes on without it.
			release(error);
			await vi.advanceTimersByTimeAsync(0);
			expect(await f.ack(socketId, second)).toBeNull();
			await f.listen(LEASE);
			expect(f.sent.at(-1)?.adoptSockets).toEqual([{ listener: second, socketId }]);
			expect(f.backend.closes()).toEqual([0]);
		},
	);
});

describe("an ordinary call", () => {
	it("takes its sockets with it, and what it left running can't ask for more", async () => {
		const f = parent();
		const [finish, returned] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const late: Promise<PromiseSettledResult<unknown>[]>[] = [];
		const goOn = async (socketId: string): Promise<PromiseSettledResult<unknown>[]> => {
			await returned.promise;
			return Promise.allSettled([
				f.open(),
				f.ack(socketId),
				f.close(socketId),
				f.changed(),
				f.read(),
				f.request("host/kv.set", { key: "DYTEST", value: true }),
			]);
		};
		const call = f.bridge.lookup(async () => {
			const socketId = await f.open();
			f.host.subscribe(() => late.push(goOn(socketId)));
			late.push(goOn(socketId));
			await finish.promise;
		});
		await vi.waitFor(() => expect(late).toHaveLength(1));
		f.backend.connections[0]?.onData("DYTEST");
		await vi.waitFor(() => expect(late).toHaveLength(2));
		expect(f.backend.closes()).toEqual([0]);
		finish.resolve();
		await call;
		expect(f.backend.closes()).toEqual([1]);
		returned.resolve();
		const outcomes = (await Promise.all(late)).flat();
		expect(outcomes.map(({ status }) => status)).toEqual(outcomes.map(() => "rejected"));
		expect(new Set(f.reasons())).toEqual(new Set(["LOOKUP_ENDED", "DENIED"]));
		expect(f.backend.connections).toHaveLength(1);
	});
	it("can't start to listen once it has returned", async () => {
		const f = parent();
		const returned = Promise.withResolvers<void>();
		const send = vi.fn(async () => ({}));
		const late: Promise<unknown>[] = [];
		await f.bridge.lookup(async () => {
			late.push(returned.promise.then(() => f.bridge.listen(send)));
		});
		returned.resolve();
		await expect(late[0]).rejects.toMatchObject(denied);
		expect(send).not.toHaveBeenCalled();
	});
});

describe("a listen call", () => {
	it("is refused before it is sent while another one is pending", async () => {
		const f = parent();
		const answer = Promise.withResolvers<void>();
		const first = f.listen(LEASE, async (request) => {
			await answer.promise;
			return granted(request);
		});
		await expect(f.listen(LEASE)).rejects.toMatchObject({ code: "LISTENER_PENDING" });
		expect(f.sent).toHaveLength(1);
		answer.resolve();
		expect(await f.changed(await first)).toBeNull();
		expect(f.statuses()).toEqual(["active"]);
	});
	it("can't be answered any more once it has ended", async () => {
		holdClock();
		const f = parent();
		const answer = Promise.withResolvers<void>();
		const listening = f.listen(LEASE, async (request) => {
			await f.open(request.listener);
			await answer.promise;
			return granted(request);
		});
		const ended = expect(listening).rejects.toMatchObject({ code: "TIMEOUT" });
		await vi.advanceTimersByTimeAsync(30_000);
		await ended;
		expect(f.backend.closes()).toEqual([1]);
		answer.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await expect(f.changed(f.candidate())).rejects.toMatchObject(denied);
		await f.listen(LEASE);
		expect(f.statuses()).toEqual(["refused", "active"]);
	});
	it("never gets a reference that was issued before", async () => {
		holdClock();
		const f = parent({ entropy: () => new Uint8Array(32).fill(7) });
		const listener = await f.listen(1_000);
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(f.listen(1_000)).rejects.toMatchObject(denied);
		expect(f.sent).toHaveLength(1);
		await expect(f.changed(listener)).rejects.toMatchObject(denied);
	});
	it("opens and closes sockets while it sets up, and nothing else", async () => {
		const f = parent();
		const outcomes: PromiseSettledResult<unknown>[] = [];
		const listener = await f.listen(LEASE, async (request) => {
			const socketId = await f.open(request.listener);
			await f.close(await f.open(request.listener), request.listener);
			const early = [
				f.ack(socketId, request.listener),
				f.changed(request.listener),
				f.read(request.listener),
			];
			outcomes.push(...(await Promise.allSettled(early)));
			return granted(request);
		});
		expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
		expect(f.reasons()).toEqual(outcomes.map(() => "LISTENER_NOT_ACTIVE"));
		expect(f.backend.acks).toEqual([]);
		expect(f.backend.closes()).toEqual([0, 1]);
		expect(await f.changed(listener)).toBeNull();
	});
	it("needs room for its listener, which one that ended gives back with its last socket", async () => {
		holdClock();
		const f = parent();
		await f.open(await f.listen(1_000));
		const release = f.backend.hold("close");
		await vi.advanceTimersByTimeAsync(1_000);
		const others = Promise.withResolvers<void>();
		const running = Array.from({ length: 14 }, () => f.bridge.lookup(() => others.promise));
		await expect(f.listen(LEASE)).rejects.toMatchObject({ code: "LOOKUP_LIMIT" });
		expect(f.sent).toHaveLength(1);
		release();
		await vi.advanceTimersByTimeAsync(0);
		await f.listen(LEASE);
		others.resolve();
		await Promise.all(running);
	});
});

describe("a listener's end", () => {
	it.each<[string, Answer, string]>([
		["a renewal has replaced it", (request) => granted(request), "active"],
		["its call was refused", () => ({}), "refused"],
	])("closes a connection that is made only after %s", async (_name, answer, first) => {
		const f = parent();
		const release = f.backend.hold("open");
		const opening: Promise<void>[] = [];
		const listening = f.listen(LEASE, async (request) => {
			opening.push(expect(f.open(request.listener)).rejects.toMatchObject(denied));
			await vi.waitFor(() => expect(f.backend.connections).toHaveLength(1));
			return answer(request);
		});
		await Promise.allSettled([listening]);
		await f.listen(LEASE);
		expect(f.statuses()).toEqual([first, "active"]);
		release();
		await Promise.all(opening);
		await vi.waitFor(() => expect(f.backend.closes()).toEqual([1]));
	});
	it("comes at once when its plugin is disabled", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		await f.open(listener);
		const forged = { method: "POST", url: SEND, headers: [], sendTicket: {} } as const;
		await expect(f.request("host/fetch", forged)).rejects.toMatchObject(denied);
		expect(f.host.disabled).toBe(true);
		expect(f.backend.closes()).toEqual([1]);
		expect(f.statuses()).toEqual(["active", "retired"]);
	});
	it("leaves no timer running, whether a renewal or the host's close brings it", async () => {
		holdClock();
		const f = parent();
		await f.listen(LEASE);
		await f.listen(LEASE);
		expect(vi.getTimerCount()).toBe(1);
		f.host.close();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("a renewal", () => {
	it("takes over the open sockets in one step and ends the rest", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const kept = await f.open(first);
		await f.close(await f.open(first), first);
		const messages: HostNotification[] = [];
		f.host.subscribe((notification) => {
			if (notification.method === "host/ws.message") messages.push(notification);
		});
		const second = await f.listen(LEASE, async (request) => {
			// Too late to be taken over.
			await f.open(first);
			f.backend.connections[0]?.onData("DYTEST");
			return granted(request);
		});
		const adoptSockets = [{ listener: first, socketId: kept }];
		expect(f.sent.at(-1)).toEqual({
			leaseMs: LEASE,
			listener: second,
			predecessor: first,
			adoptSockets,
		});
		expect(f.decided.at(-1)).toEqual({
			listener: second,
			params: { controlId: expect.any(String), status: "active", adoptedSocketIds: [kept] },
		});
		expect(f.backend.closes()).toEqual([0, 1, 1]);
		expect(await f.ack(kept, second)).toBeNull();
		await expect(f.ack(kept, first)).rejects.toMatchObject(denied);
		expect(f.reasons()).toEqual(["LISTENER_ENDED"]);
		expect(f.statuses()).toEqual(["active", "active"]);
		await vi.waitFor(() => expect(messages).toHaveLength(1));
		expect(messages).toEqual([
			{
				jsonrpc: "2.0",
				listener: second,
				method: "host/ws.message",
				params: { socketId: kept, data: "DYTEST" },
			},
		]);
	});
	const unusable: [string, Answer][] = [
		["grants more than was asked", (request) => granted(request, request.leaseMs + 1)],
		["names another listener", (request) => granted({ ...request, listener: ref(9) })],
		["leaves a socket out", (request) => granted({ ...request, adoptSockets: undefined })],
		["is a bare lease", ({ leaseMs }) => ({ structuredContent: { leaseMs } })],
		["asks for input", (request) => ({ ...granted(request), resultType: "input_required" })],
		["is empty", () => ({})],
	];
	it.each(unusable)(
		"whose answer %s leaves the current listener and its deadline alone",
		async (_name, answer) => {
			holdClock();
			const f = parent();
			const first = await f.listen(10_000);
			const socketId = await f.open(first);
			await vi.advanceTimersByTimeAsync(4_000);
			await expect(f.listen(60_000, answer)).rejects.toMatchObject(refused);
			await expect(f.ack(socketId, f.candidate())).rejects.toMatchObject(denied);
			await vi.advanceTimersByTimeAsync(5_999);
			expect(await f.ack(socketId, first)).toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			await expect(f.changed(first)).rejects.toMatchObject(denied);
			expect(f.statuses()).toEqual(["active", "refused", "retired"]);
		},
	);
	it("whose call fails leaves the current listener alone and passes the failure on", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const failure = new Error("DYTEST");
		const failing = f.listen(LEASE, () => {
			throw failure;
		});
		await expect(failing).rejects.toBe(failure);
		await f.listen(LEASE, (request) => ({ ...granted(request), isError: true }));
		expect(await f.changed(first)).toBeNull();
		expect(f.statuses()).toEqual(["active", "refused", "refused"]);
	});
	it("can't close a socket it is to take over before it has", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const socketId = await f.open(first);
		const second = await f.listen(LEASE, async (request) => {
			await expect(f.close(socketId, request.listener)).rejects.toMatchObject(denied);
			return granted(request);
		});
		expect(f.backend.closes()).toEqual([0]);
		await f.close(socketId, second);
		expect(f.backend.closes()).toEqual([1]);
	});
	it("moves no socket when one of them has closed", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const [kept, closed] = [await f.open(first), await f.open(first)];
		const renewing = f.listen(LEASE, async (request) => {
			await f.close(closed, first);
			return granted(request);
		});
		await expect(renewing).rejects.toMatchObject(refused);
		expect(await f.ack(kept, first)).toBeNull();
		expect(f.statuses()).toEqual(["active", "refused"]);
	});
	it("moves no socket while one of them is closing", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const [kept, closing] = [await f.open(first), await f.open(first)];
		const release = f.backend.hold("close");
		const closed: Promise<null>[] = [];
		const renewing = f.listen(LEASE, async (request) => {
			closed.push(f.close(closing, first));
			await vi.waitFor(() => expect(f.backend.closes()).toEqual([0, 1]));
			return granted(request);
		});
		await expect(renewing).rejects.toMatchObject(refused);
		expect(await f.ack(kept, first)).toBeNull();
		release();
		expect(await Promise.all(closed)).toEqual([null]);
	});
	it.each([
		["with its socket", [1]],
		["without a socket", []],
	])(
		"can't bring back a listener that ended meanwhile %s; the next call starts afresh",
		async (_name, closes) => {
			holdClock();
			const f = parent();
			const first = await f.listen(1_000);
			if (closes.length) await f.open(first);
			const renewing = f.listen(LEASE, async (request) => {
				await vi.advanceTimersByTimeAsync(1_000);
				return granted(request);
			});
			await expect(renewing).rejects.toMatchObject(refused);
			expect(f.backend.closes()).toEqual(closes);
			await f.listen(LEASE);
			await expect(f.changed(first)).rejects.toMatchObject(denied);
			expect(f.sent.map(({ predecessor }) => predecessor)).toEqual([undefined, first, undefined]);
			expect(f.statuses()).toEqual(["active", "retired", "refused", "active"]);
		},
	);
	it.each([
		["finish", undefined],
		["fail", new Error("DYTEST")],
	])("lets an acknowledgement its predecessor started %s by itself", async (_end, error) => {
		const f = parent();
		const first = await f.listen(LEASE);
		const socketId = await f.open(first);
		const release = f.backend.hold("ack");
		const started = Promise.allSettled([f.ack(socketId, first)]);
		await vi.waitFor(() => expect(f.backend.acks).toHaveLength(1));
		const second = await f.listen(LEASE);
		release(error);
		expect(await started).toMatchObject([
			error ? { status: "rejected", reason: denied } : { status: "fulfilled", value: null },
		]);
		expect(await f.ack(socketId, second)).toBeNull();
		expect(f.backend.closes()).toEqual([0]);
	});
	it("lets a close its predecessor started finish by itself", async () => {
		const f = parent();
		const first = await f.listen(LEASE);
		const [kept, closing] = [await f.open(first), await f.open(first)];
		const release = f.backend.hold("close");
		const closed = f.close(closing, first);
		await vi.waitFor(() => expect(f.backend.closes()).toEqual([0, 1]));
		const second = await f.listen(LEASE);
		release();
		expect(await closed).toBeNull();
		expect(await f.ack(kept, second)).toBeNull();
	});
	it("cuts off an answer its predecessor is still waiting for", async () => {
		const answer = Promise.withResolvers<Response>();
		const asked = vi.fn(() => answer.promise);
		const f = parent({ answer: asked });
		const reading = expect(f.read(await f.listen(LEASE))).rejects.toMatchObject(denied);
		await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
		await f.listen(LEASE);
		answer.resolve(Response.json({ ok: true }));
		await reading;
	});
	it("cuts off its predecessor's stream, whose chunks all carry that reference", async () => {
		const body = new TextEncoder().encode("DYTEST");
		const f = parent({
			answer: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(body);
						},
					}),
				),
		});
		const listener = await f.listen(LEASE);
		const { streamId } = await f.request(
			"host/fetch",
			{ method: "GET", url: HISTORY, headers: [], stream: true },
			listener,
		);
		await vi.waitFor(() => expect(f.chunks).toHaveLength(1));
		await f.listen(LEASE);
		await vi.waitFor(() => expect(f.chunks).toHaveLength(2));
		const frame = { jsonrpc: "2.0", listener, method: "host/stream.chunk" };
		const base64 = Buffer.from(body).toString("base64url");
		expect(f.chunks).toEqual([
			{ ...frame, params: { streamId, sequence: 0, base64, done: false } },
			{ ...frame, params: { streamId, sequence: 1, base64: "", done: true, error: "DENIED" } },
		]);
	});
});

describe("a listener reference", () => {
	it("means nothing to a parent that didn't issue it", async () => {
		const f = parent();
		const foreign = await parent().listen(LEASE);
		await f.listen(LEASE);
		for (const listener of [ref(9), foreign])
			await expect(f.changed(listener)).rejects.toMatchObject(denied);
		expect(f.reasons()).toEqual(["LISTENER_UNKNOWN", "LISTENER_UNKNOWN"]);
	});
	it("covers its own sockets, and only its own", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		const own = await f.open(listener);
		const ordinary = await f.open();
		await expect(f.ack(own)).rejects.toMatchObject(denied);
		await expect(f.close(own)).rejects.toMatchObject(denied);
		await expect(f.ack(ordinary, listener)).rejects.toMatchObject(denied);
		await expect(f.close(ordinary, listener)).rejects.toMatchObject(denied);
		expect(f.backend.acks).toEqual([]);
		expect(f.backend.closes()).toEqual([0, 0]);
		await f.ack(own, listener);
		await f.ack(ordinary);
		expect(f.backend.acks).toHaveLength(2);
	});
	it("has to be presented, also by work the listener's own event started", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		await f.open(listener);
		const outcomes = Promise.withResolvers<PromiseSettledResult<null>[]>();
		f.host.subscribe((notification) => {
			if (notification.method === "host/ws.message")
				outcomes.resolve(Promise.allSettled([f.changed(), f.changed(notification.listener)]));
		});
		f.backend.connections[0]?.onData("DYTEST");
		const statuses = (await outcomes.promise).map(({ status }) => status);
		expect(statuses).toEqual(["rejected", "fulfilled"]);
		expect(f.reasons()).toEqual(["LISTENER_NOT_PRESENTED"]);
	});
	it("allows three new connections and three requests until it is renewed", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		const threeOfFour = ["fulfilled", "fulfilled", "fulfilled", "rejected"];
		for (const start of [f.open, f.read]) {
			const outcomes = await Promise.allSettled([1, 2, 3, 4].map(() => start(listener)));
			expect(outcomes.map(({ status }) => status)).toEqual(threeOfFour);
		}
		expect(f.reasons()).toEqual(["LISTENER_RECONNECT_LIMIT", "LISTENER_RECONNECT_LIMIT"]);
		const renewed = await f.listen(LEASE);
		await f.open(renewed);
		expect(f.backend.closes()).toEqual([0, 0, 0, 0]);
	});
	it("is on every chunk of an answer too large to come in one", async () => {
		const f = parent({ answer: () => new Response("x".repeat(MAX_INLINE_BYTES + 1)) });
		const listener = await f.listen(LEASE);
		const { streamId } = await f.read(listener);
		await vi.waitFor(() => expect(f.chunks).toHaveLength(2));
		expect(f.chunks).toEqual(
			[false, true].map((done, sequence) => ({
				jsonrpc: "2.0",
				listener,
				method: "host/stream.chunk",
				params: { streamId, sequence, base64: expect.any(String), done },
			})),
		);
	});
	it("doesn't let a listener use the ticket of a channel_send call", async () => {
		const answer = vi.fn(() => Response.json({ ok: true }));
		const f = parent({ answer });
		const listener = await f.listen(LEASE);
		const message = {
			method: "POST",
			url: SEND,
			headers: [["Content-Type", "text/plain"]],
		} as const;
		const body = Buffer.from("DYTEST");
		const now = Date.now();
		const sendTicket = f.host.mintTicket({
			...message,
			outboxId: "00000000000000000000000003",
			body,
			mintedAt: now,
			deliverBy: now + 60_000,
		});
		const params = { ...message, body: { base64: body.toString("base64url") }, sendTicket };
		await expect(f.request("host/fetch", params, listener)).rejects.toMatchObject(denied);
		expect(f.reasons()).toEqual(["LISTENER_SEND_FORBIDDEN"]);
		expect(answer).not.toHaveBeenCalled();
		// Refused before anybody looked it up, so it still serves the call it was minted for.
		expect(await f.bridge.lookup(() => f.request("host/fetch", params))).toMatchObject({
			status: 200,
		});
	});
});

describe("an event's acknowledgement", () => {
	it.each([
		["fails", new Error("DYTEST"), "DENIED"],
		["doesn't finish in time", undefined, "TIMEOUT"],
	])("that %s closes its socket", async (_end, error, code) => {
		holdClock();
		const f = parent();
		const listener = await f.listen(LEASE);
		const socketId = await f.open(listener);
		const release = f.backend.hold("ack");
		const acking = expect(f.ack(socketId, listener)).rejects.toMatchObject({ code });
		await vi.advanceTimersByTimeAsync(0);
		expect(f.backend.acks).toHaveLength(1);
		if (error) release(error);
		else await vi.advanceTimersByTimeAsync(30_000);
		await acking;
		expect(f.backend.closes()).toEqual([1]);
	});
});

describe("a decision", () => {
	const accepted: Answer = (request) => granted(request);
	const empty: Answer = () => ({});
	it.each([
		["active", "refused", accepted],
		["refused", "active", empty],
	] as const)(
		"that says %s holds the pending place until the acknowledgement that repeats it",
		async (status, other, answer) => {
			const f = parent();
			f.child.acknowledges = () => false;
			const listening = Promise.allSettled([f.listen(LEASE, answer)]);
			await vi.waitFor(() => expect(f.decided).toHaveLength(1));
			const [decision] = f.decided;
			if (!decision) throw new Error("DYTEST decision missing");
			const { listener, params } = decision;
			expect(params.status).toBe(status);
			await f.acknowledge(ref(9), params);
			await f.acknowledge(listener, { ...params, controlId: ref(9).id });
			await f.acknowledge(listener, { controlId: params.controlId, status: other });
			await expect(f.listen(LEASE)).rejects.toMatchObject({ code: "LISTENER_PENDING" });
			await f.acknowledge(listener, params);
			expect(await listening).toMatchObject([
				status === "active" ? { value: listener } : { reason: refused },
			]);
			f.child.acknowledges = () => true;
			await f.listen(LEASE);
		},
	);
	it.each([
		["active", LEASE, accepted],
		["refused", LEASE, empty],
		["retired", 1_000, accepted],
	] as const)(
		"that says %s and is never acknowledged closes the channel after five seconds",
		async (status, leaseMs, answer) => {
			holdClock();
			const f = parent();
			f.child.acknowledges = (told) => told !== status;
			const listening = Promise.allSettled([f.listen(leaseMs, answer)]);
			await vi.advanceTimersByTimeAsync(status === "retired" ? leaseMs : 0);
			expect(f.statuses().at(-1)).toBe(status);
			await vi.advanceTimersByTimeAsync(4_999);
			expect(await f.changed()).toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			await expect(f.listen(LEASE)).rejects.toMatchObject({ code: "HOST_CLOSED" });
			expect(await listening).toMatchObject([
				status === "retired" ? { value: f.sent[0]?.listener } : { reason: denied },
			]);
		},
	);
	it.each([
		["active", accepted, denied],
		["refused", empty, refused],
	] as const)(
		"that says %s fails its call when the child is gone before it has acknowledged it",
		async (_status, answer, failure) => {
			const f = parent();
			f.child.acknowledges = () => false;
			const listening = expect(f.listen(LEASE, answer)).rejects.toMatchObject(failure);
			await vi.waitFor(() => expect(f.decided).toHaveLength(1));
			f.bridge.endListeners();
			await listening;
		},
	);
	it("isn't sent for a call that never went out", async () => {
		const f = parent();
		const failure = new Error("DYTEST");
		const failing = f.listen(LEASE, undefined, () => Promise.reject(failure));
		await expect(failing).rejects.toBe(failure);
		expect(f.decided).toEqual([]);
		await f.listen(LEASE);
		expect(f.statuses()).toEqual(["active"]);
	});
	it("isn't sent to a child that is gone, whose listener still ends", async () => {
		const f = parent();
		const listener = await f.listen(LEASE);
		await f.open(listener);
		f.bridge.endListeners();
		await expect(f.changed(listener)).rejects.toMatchObject(denied);
		await expect(f.listen(LEASE)).rejects.toMatchObject(denied);
		expect(f.backend.closes()).toEqual([1]);
		expect(f.sent).toHaveLength(1);
		expect(f.statuses()).toEqual(["active"]);
	});
});

describe("a channel plugin that listens", () => {
	function listening(listen: NonNullable<ChannelPluginDefinition["listen"]>) {
		const unused = (): never => {
			throw new PluginError("UNSUPPORTED");
		};
		const entry = defineChannelPlugin({
			manifest,
			describe: () => ({ channel: "chat", mutations: [], attachments: false, listen: true }),
			probe: () => ({ status: "ok" }),
			sync: unused,
			fetchBody: unused,
			send: unused,
			reconcileSend: unused,
			listen,
		});
		const backend = provider();
		const { upstreams, socketUpstreams } = backend;
		const plugin = { manifest, entry };
		const hub = createMockHub({ mode: "in-memory", plugin, upstreams, socketUpstreams });
		cleanups.push(() => hub.close());
		return {
			backend,
			hub,
			listen: async (args: Record<string, unknown> = {}): Promise<ListenerListenResult> => {
				const reply = await hub.call("channel_listen", { leaseMs: LEASE, ...args });
				return ListenerListenResult.parse(reply.structuredContent);
			},
		};
	}
	/** Handles an event the way the SDK's README does. */
	const receive: NonNullable<ChannelPluginDefinition["listen"]> = async (
		{ leaseMs },
		{ listener },
	) => {
		const { adopted, ws } = listener;
		for (const socket of adopted.length > 0 ? adopted : [await ws.open(EVENTS)])
			socket.subscribe((envelopeId) => {
				listener
					.changed()
					.then(() => socket.sendAck(envelopeId))
					.catch(() => {});
			});
		return { leaseMs };
	};
	it("goes on after its call, across a renewal and until the hub closes", async () => {
		const contexts: ChannelListenContext[] = [];
		const { backend, hub, listen } = listening((args, context) => {
			contexts.push(context);
			return receive(args, context);
		});
		const request = vi.spyOn(hub.host, "request");
		const changes = () =>
			request.mock.calls
				.filter(([method]) => method === "host/changed")
				.map(([, , options]) => options?.listener);
		const first = await listen();
		backend.connections[0]?.onData("DYTEST-1");
		await vi.waitFor(() => expect(backend.acks).toEqual(["DYTEST-1"]));
		const second = await listen();
		backend.connections[0]?.onData("DYTEST-2");
		await vi.waitFor(() => expect(backend.acks).toEqual(["DYTEST-1", "DYTEST-2"]));
		expect(changes()).toEqual([first.listener, second.listener]);
		expect(second.adoptSockets).toEqual([
			{ listener: first.listener, socketId: expect.any(String) },
		]);
		expect(hub.host.denials).toEqual([]);
		expect(contexts.map(({ listener }) => listener.signal.aborted)).toEqual([true, false]);
		for (const context of contexts) await expect(context.changed()).rejects.toMatchObject(denied);
		expect(backend.closes()).toEqual([0]);
		await hub.close();
		expect(backend.closes()).toEqual([1]);
	});
	it("loses no event when a renewal comes between its two steps", async () => {
		const { backend, hub, listen } = listening(receive);
		await listen();
		const [between, renewed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const signalled: (ListenerRef | undefined)[] = [];
		const request = hub.host.request.bind(hub.host);
		vi.spyOn(hub.host, "request").mockImplementation(
			async <M extends HostMethod>(
				method: M,
				params: HostMethods[M]["params"],
				options?: HostRequestOptions,
			): Promise<HostMethods[M]["result"]> => {
				const result = await request(method, params, options);
				if (method === "host/changed") signalled.push(options?.listener);
				// The answer to the first step waits for the renewal.
				between.resolve();
				await renewed.promise;
				return result;
			},
		);
		backend.connections[0]?.onData("DYTEST");
		await between.promise;
		const { listener } = await listen();
		renewed.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		// Unacknowledged, so the provider sends it once more.
		expect(backend.acks).toEqual([]);
		backend.connections[0]?.onData("DYTEST");
		await vi.waitFor(() => expect(backend.acks).toEqual(["DYTEST"]));
		expect(signalled).toHaveLength(2);
		expect(signalled.at(-1)).toEqual(listener);
	});
	it("can't keep a socket it opened in its own name", async () => {
		let own: PluginContext | undefined;
		const { backend, hub, listen } = listening(async ({ leaseMs }) => {
			await own?.ws.open(EVENTS);
			return { leaseMs };
		});
		// Nothing in this context ends with a call.
		own = createPluginContext({ plugin: manifest.id }, hub.host, new AbortController().signal);
		await listen();
		expect(backend.closes()).toEqual([1]);
	});
	it.each([[null], ["DYTEST"], [[]]])(
		"is refused %j as its arguments, like any other call",
		async (args) => {
			const { hub, listen } = listening(({ leaseMs }) => ({ leaseMs }));
			for (const name of ["channel_describe", "channel_listen"])
				await expect(hub.call(name, args as never)).rejects.toMatchObject({
					code: "MCP_REQUEST_REFUSED",
				});
			await listen();
		},
	);
	it("gets the parent's own names, whatever the caller put in their place", async () => {
		const { listen } = listening(({ leaseMs }) => ({ leaseMs }));
		const forged = {
			listener: ref(7),
			predecessor: ref(8),
			adoptSockets: [{ listener: ref(8), socketId: "DYTEST" }],
		};
		const { listener, adoptSockets } = await listen(forged);
		expect(listener).not.toEqual(ref(7));
		expect(adoptSockets).toBeUndefined();
	});
	it("can listen again after a call that failed", async () => {
		let calls = 0;
		const { backend, hub, listen } = listening(async ({ leaseMs }, { listener }) => {
			await listener.ws.open(EVENTS);
			if (++calls === 1) throw new PluginError("RATE_LIMITED");
			return { leaseMs };
		});
		expect((await hub.call("channel_listen", { leaseMs: LEASE })).isError).toBe(true);
		expect(backend.closes()).toEqual([1]);
		await listen();
		expect(backend.closes()).toEqual([1, 0]);
	});
	it("is the only kind that is offered a way to listen", () => {
		const { hub } = listening(({ leaseMs }) => ({ leaseMs }));
		const tool = createMockHub({ mode: "in-memory", plugin: toolFixture(), upstreams: [] });
		cleanups.push(() => tool.close());
		expect(hub.host.listeners).toBeDefined();
		expect(tool.host.listeners).toBeUndefined();
	});
});

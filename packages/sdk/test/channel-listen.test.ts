import { PassThrough, Writable } from "node:stream";
import { HOST_FRAME_TAG } from "@draftyak/protocol/host-channel";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ChannelListenContext,
	type ChannelPluginDefinition,
	defineChannelPlugin,
} from "../src/channel.ts";
import type { HostSocket } from "../src/context.ts";
import { PluginError } from "../src/errors.ts";
import type { ListenerScope } from "../src/listener.ts";
import { type PluginEntry, serve } from "../src/serve.ts";
import { stdioHost } from "../src/stdio.ts";
import { type Ask, channelManifest, served } from "./definitions-fixtures.ts";
import { EVENTS, LEASE, listenerFixture, ref } from "./listener-fixture.ts";

type Listen = NonNullable<ChannelPluginDefinition["listen"]>;
const denied = { code: "DENIED" };
function plugin(listen?: Listen): PluginEntry {
	return defineChannelPlugin({
		manifest: channelManifest,
		describe: () => ({ channel: "chat", mutations: [], attachments: false, listen: true }),
		probe: () => ({ status: "ok" }),
		sync: () => ({ changes: [], cursor: "next", more: false }),
		fetchBody: () => {
			throw new PluginError("NOT_FOUND");
		},
		send: () => ({}),
		reconcileSend: () => ({ candidates: [], complete: true }),
		listen,
	});
}
const call = (ask: Ask, args: Record<string, unknown>) =>
	ask("tools/call", { name: "channel_listen", arguments: args });

describe("a listen handler", () => {
	it("gets a listener that outlives its call, and nothing else that does", async () => {
		const f = listenerFixture();
		const asked: unknown[] = [];
		const held: { context: ChannelListenContext; socket: HostSocket }[] = [];
		const entry = plugin(async (args, context) => {
			asked.push(args);
			held.push({ context, socket: await context.listener.ws.open(EVENTS) });
			return { leaseMs: args.leaseMs - 1_000 };
		});
		await served(
			entry,
			async (ask) => {
				const { result } = await call(ask, { leaseMs: LEASE, listener: ref(1) });
				expect(result?.structuredContent).toEqual({ leaseMs: LEASE - 1_000, listener: ref(1) });
				expect(asked).toEqual([{ leaseMs: LEASE }]);
				f.decide(ref(1), "active");
				for (const { context, socket } of held) {
					expect(context.signal.aborted).toBe(true);
					await expect(context.changed()).rejects.toMatchObject(denied);
					expect(context.listener.signal.aborted).toBe(false);
					await socket.sendAck("envelope-1");
					await context.listener.changed();
				}
				expect(f.requests).toEqual([
					{ method: "host/ws.open", params: { url: EVENTS }, listener: ref(1) },
					{
						method: "host/ws.send",
						params: { socketId: "socket-1", envelopeId: "envelope-1" },
						listener: ref(1),
					},
					{ method: "host/changed", params: {}, listener: ref(1) },
				]);
			},
			{},
			f.host,
		);
	});
	it("can't open a socket that would end with the call", async () => {
		const f = listenerFixture();
		const errors: unknown[] = [];
		const entry = plugin(async ({ leaseMs }, context) => {
			await context.ws.open(EVENTS).catch((error: unknown) => errors.push(error));
			return { leaseMs };
		});
		await served(
			entry,
			async (ask) => {
				await call(ask, { leaseMs: LEASE, listener: ref(1) });
				expect(errors).toEqual([expect.objectContaining(denied)]);
				expect(f.requests).toEqual([]);
			},
			{},
			f.host,
		);
	});
	it("sees the sockets a renewal takes over, and its answer repeats them", async () => {
		const f = listenerFixture();
		const adopted: string[][] = [];
		const entry = plugin(async ({ leaseMs }, { listener }) => {
			adopted.push(listener.adopted.map(({ id }) => id));
			if (listener.adopted.length === 0) await listener.ws.open(EVENTS);
			return { leaseMs };
		});
		await served(
			entry,
			async (ask) => {
				await call(ask, { leaseMs: LEASE, listener: ref(1) });
				f.decide(ref(1), "active");
				const renewal = {
					leaseMs: LEASE,
					listener: ref(2),
					adoptSockets: [{ listener: ref(1), socketId: "socket-1" }],
				};
				const { result } = await call(ask, { ...renewal, predecessor: ref(1) });
				expect(result?.structuredContent).toEqual(renewal);
				expect(adopted).toEqual([[], ["socket-1"]]);
			},
			{},
			f.host,
		);
	});
	const failures: [string, Listen, string][] = [
		[
			"fails",
			() => {
				throw new PluginError("RATE_LIMITED");
			},
			"RATE_LIMITED",
		],
		["grants more than was asked", ({ leaseMs }) => ({ leaseMs: leaseMs + 1 }), "TRANSIENT"],
		["grants too little", () => ({ leaseMs: 999 }), "TRANSIENT"],
		[
			"names a listener itself",
			({ leaseMs }) => Object.assign({ leaseMs }, { listener: ref(9) }),
			"TRANSIENT",
		],
		["answers nothing", () => undefined as never, "TRANSIENT"],
	];
	it.each(failures)("that %s gives its candidate up", async (_name, answer, code) => {
		const f = listenerFixture();
		const scopes: ListenerScope[] = [];
		const entry = plugin((args, context) => {
			scopes.push(context.listener);
			return scopes.length === 1 ? answer(args, context) : { leaseMs: args.leaseMs };
		});
		await served(
			entry,
			async (ask) => {
				const refused = await call(ask, { leaseMs: LEASE, listener: ref(1) });
				expect(refused.result).toMatchObject({ isError: true, structuredContent: { code } });
				await expect(scopes[0]?.committed).rejects.toMatchObject(denied);
				const next = await call(ask, { leaseMs: LEASE, listener: ref(2) });
				expect(next.result?.structuredContent).toEqual({ leaseMs: LEASE, listener: ref(2) });
			},
			{},
			f.host,
		);
	});
	it("isn't run without a listener, or through a host that admits none", async () => {
		const f = listenerFixture();
		let runs = 0;
		const entry = plugin(({ leaseMs }) => {
			runs++;
			return { leaseMs };
		});
		await served(
			entry,
			async (ask) => {
				const { result } = await call(ask, { leaseMs: LEASE });
				expect(result).toMatchObject({ isError: true });
				expect(result).not.toHaveProperty("structuredContent");
			},
			{},
			f.host,
		);
		await served(entry, async (ask) => {
			const { result } = await call(ask, { leaseMs: LEASE, listener: ref(1) });
			expect(result).toMatchObject({ isError: true, structuredContent: { code: "UNSUPPORTED" } });
		});
		expect(runs).toBe(0);
	});
});

it("acknowledges the parent's decisions from the start, even in a plugin that can't listen", async () => {
	const f = listenerFixture();
	await served(
		plugin(),
		async () => {
			const decision = f.decide(ref(1), "refused");
			expect(f.acks).toEqual([decision]);
		},
		{},
		f.host,
	);
});

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closing.splice(0)) await close();
});
const metadata = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};
/** A listen call over stdio, up to the moment its handler has asked for a socket. */
async function overStdio(listen: Listen) {
	const input = new PassThrough();
	const frames: Record<string, unknown>[] = [];
	const host = stdioHost({
		input,
		output: new Writable({
			write(chunk, _encoding, callback) {
				const line: string = chunk.toString();
				frames.push(JSON.parse(line.startsWith(HOST_FRAME_TAG) ? line.slice(1) : line));
				callback();
			},
		}),
	});
	const handle = serve(plugin(listen), { host });
	closing.push(async () => {
		await handle.close();
		host.close();
	});
	const send = (message: object, tag = HOST_FRAME_TAG): void => {
		input.write(`${tag}${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	};
	/** The frame the plugin writes next. */
	let read = 0;
	const next = async (): Promise<Record<string, unknown>> => {
		await expect.poll(() => frames.length, { interval: 5, timeout: 5_000 }).toBeGreaterThan(read);
		return frames[read++] ?? {};
	};
	const args = { leaseMs: LEASE, listener: ref(1) };
	const params = { name: "channel_listen", arguments: args, _meta: metadata };
	send({ id: 1, method: "tools/call", params }, "");
	const opening = await next();
	expect(opening).toMatchObject({ listener: ref(1), method: "host/ws.open" });
	return { frames, send, next, opening };
}
const decision = (status: string, value: number) => ({
	listener: ref(1),
	method: "host/listener.disposition",
	params: { controlId: ref(value).id, status },
});

describe("a listen call over stdio", () => {
	it("leaves a listener that works until the parent retires it", async () => {
		const { frames, send, next, opening } = await overStdio(async ({ leaseMs }, { listener }) => {
			const socket = await listener.ws.open(EVENTS);
			socket.subscribe((envelopeId) => {
				listener
					.changed()
					.then(() => socket.sendAck(envelopeId))
					.catch(() => {});
			});
			return { leaseMs };
		});
		send({ id: opening.id, result: { socketId: "socket-1" } });
		expect(await next()).toMatchObject({
			id: 1,
			result: { structuredContent: { leaseMs: LEASE, listener: ref(1) } },
		});
		send({
			listener: ref(1),
			method: "host/ws.message",
			params: { socketId: "socket-1", data: "envelope-1" },
		});
		send(decision("active", 8));
		const steps: [string, object][] = [
			["host/listener.ack", { controlId: ref(8).id, status: "active" }],
			["host/changed", {}],
			["host/ws.send", { socketId: "socket-1", envelopeId: "envelope-1" }],
		];
		for (const [method, params] of steps) {
			const frame = await next();
			expect(frame).toMatchObject({ listener: ref(1), method, params });
			if (frame.id) send({ id: frame.id, result: null });
		}
		send(decision("retired", 9));
		expect(await next()).toMatchObject({
			listener: ref(1),
			method: "host/listener.ack",
			params: { controlId: ref(9).id, status: "retired" },
		});
		send({
			listener: ref(1),
			method: "host/ws.message",
			params: { socketId: "socket-1", data: "envelope-2" },
		});
		expect(frames).toHaveLength(6);
	});
	it("gives its candidate up when the parent cancels it", async () => {
		const ended = Promise.withResolvers<void>();
		const { send, next, opening } = await overStdio(async ({ leaseMs }, { listener }) => {
			listener.signal.addEventListener("abort", () => ended.resolve(), { once: true });
			await listener.ws.open(EVENTS);
			return { leaseMs };
		});
		send({ method: "notifications/cancelled", params: { requestId: 1, _meta: metadata } }, "");
		await ended.promise;
		expect(await next()).toMatchObject({
			method: "host/cancel",
			params: { requestId: opening.id },
		});
	});
});

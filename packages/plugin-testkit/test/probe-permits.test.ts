import { createFake, createToolUpstream, TOOL_FEED, TOOL_SECRET_PATH } from "@draftyak/fakes";
import { LOOKUP_PERMIT_META_KEY } from "@draftyak/protocol/host-channel";
import { type CanonicalToolName, canonicalToolsV1 } from "@draftyak/protocol/tool-v1";
import {
	defineToolPlugin,
	type PluginCallMetadata,
	type PluginContext,
	type PluginTool,
	type ToolContext,
	type ToolPluginDefinition,
} from "@draftyak/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { createMockHub, type MockHub, type MockPlugin } from "../src/index.ts";
import { toolFixture } from "./fixtures/tool/plugin.ts";

interface Declared {
	readonly tool: { readonly kinds: readonly [{ readonly kind: "kb.lookup" }] };
}
const ADDRESS = "secret://calendarUrl";
const sizes = { status: "ok", bytes: 0, items: 0 } as const;
const calls = {
	tool_probe: { args: {}, result: sizes },
	"kb.lookup": { args: { topic: "test" }, result: { entries: [] } },
};
const hubs: MockHub[] = [];
afterEach(async () => {
	await Promise.all(hubs.splice(0).map((hub) => hub.close()));
	vi.useRealTimers();
});
function clock(): void {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
}
function hubFor(plugin: MockPlugin) {
	const upstream = createToolUpstream();
	const hub = createMockHub({
		mode: "in-memory",
		plugin,
		upstreams: [upstream],
		secrets: { calendarUrl: upstream.secretUrl },
	});
	hubs.push(hub);
	return { hub, upstream };
}
/** A plugin as its author defines it. */
function defined(probe: ToolPluginDefinition<Declared>["probe"]): MockPlugin {
	const { manifest } = toolFixture();
	return {
		manifest,
		entry: defineToolPlugin({
			manifest: manifest as Declared,
			probe,
			lookup: { "kb.lookup": () => ({ entries: [] }) },
		}),
	};
}
/** A plugin whose handlers also see their call's metadata, and so its permit. */
function raw(handlers: Readonly<Record<string, PluginTool["handler"]>>): MockPlugin {
	const { manifest, entry } = toolFixture();
	const tools = Object.entries(handlers).map(([name, handler]) => ({
		name,
		inputSchema: canonicalToolsV1[name as CanonicalToolName].arguments,
		handler,
	}));
	return { manifest, entry: { ...entry, tools } };
}
function permitOf(metadata: PluginCallMetadata): string {
	const permit = metadata[LOOKUP_PERMIT_META_KEY];
	expect(permit).toMatch(/^[A-Za-z0-9_-]{43}$/);
	return permit as string;
}
const outcome = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "ok",
		(error: { code: string }) => error.code,
	);
const read = async (context: Pick<ToolContext, "fetch">): Promise<string> =>
	(await context.fetch(ADDRESS)).text();
async function reads(context: PluginContext, count: number): Promise<string[]> {
	const outcomes: string[] = [];
	for (let index = 0; index < count; index++) outcomes.push(await outcome(read(context)));
	return outcomes;
}
/** A request that goes around the SDK, with any permit or none. */
const request = (hub: MockHub, lookupPermit?: string): Promise<string> =>
	outcome(
		hub.host.request("host/fetch", {
			method: "GET",
			url: ADDRESS,
			headers: [],
			...(lookupPermit === undefined ? {} : { lookupPermit }),
		}),
	);

it("lets a probe read the secret address and answer with its status and sizes", async () => {
	const { hub, upstream } = hubFor(
		defined(async (_args, context) => {
			const feed = await read(context);
			const items = feed.split("BEGIN:VEVENT").length - 1;
			return { status: "ok", bytes: Buffer.byteLength(feed), items };
		}),
	);
	expect((await hub.call("tool_probe", {})).structuredContent).toEqual({
		status: "ok",
		bytes: Buffer.byteLength(TOOL_FEED),
		items: 2,
	});
	expect(upstream.recorder.takeRequests().map(({ target }) => target)).toEqual([TOOL_SECRET_PATH]);
	expect(hub.host.denials).toEqual([]);
});

it("refuses a probe's answer that carries what it read", async () => {
	const { hub } = hubFor(
		raw({ tool_probe: async (_args, context) => ({ ...sizes, sample: await read(context) }) }),
	);
	await expect(hub.call("tool_probe", {})).rejects.toThrow("TOOL_RESULT_OFF_SCHEMA");
});

it("gives every probe four requests of its own and refuses the fifth before dispatch", async () => {
	const outcomes: string[][] = [];
	const { hub, upstream } = hubFor(
		raw({
			async tool_probe(_args, context) {
				outcomes.push(await reads(context, 5));
				return sizes;
			},
		}),
	);
	for (let probe = 0; probe < 2; probe++) await hub.call("tool_probe", {});
	const spent = ["ok", "ok", "ok", "ok", "DENIED"];
	expect(outcomes).toEqual([spent, spent]);
	expect(upstream.recorder.takeRequests()).toHaveLength(8);
	expect(hub.host.denials).toMatchObject([
		{ reason: "LOOKUP_REQUEST_LIMIT", lookup: 1 },
		{ reason: "LOOKUP_REQUEST_LIMIT", lookup: 2 },
	]);
});

it.each([
	["tool_probe", "kb.lookup"],
	["kb.lookup", "tool_probe"],
] as const)(
	"keeps %s's permit and budget apart from those of a %s during it",
	async (outer, inner) => {
		const outcomes: Record<string, string[]> = {};
		const permits: string[] = [];
		const started = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		const { hub, upstream } = hubFor(
			raw({
				async [outer](_args, context, metadata) {
					permits.push(permitOf(metadata));
					const first = await reads(context, 1);
					started.resolve();
					await resumed.promise;
					outcomes.ended = [await request(hub, permits[1])];
					outcomes[outer] = [...first, ...(await reads(context, 4))];
					return calls[outer].result;
				},
				async [inner](_args, context, metadata) {
					permits.push(permitOf(metadata));
					outcomes[inner] = await reads(context, 5);
					return calls[inner].result;
				},
			}),
		);
		const running = hub.call(outer, calls[outer].args);
		await Promise.race([started.promise, running]);
		expect((await hub.call(inner, calls[inner].args)).structuredContent).toEqual(
			calls[inner].result,
		);
		resumed.resolve();
		expect((await running).structuredContent).toEqual(calls[outer].result);
		const spent = ["ok", "ok", "ok", "ok", "DENIED"];
		expect(outcomes).toEqual({ [inner]: spent, ended: ["DENIED"], [outer]: spent });
		expect(new Set(permits).size).toBe(2);
		expect(upstream.recorder.takeRequests()).toHaveLength(8);
		expect(hub.host.denials).toMatchObject([
			{ reason: "LOOKUP_REQUEST_LIMIT", lookup: 2 },
			{ reason: "LOOKUP_REQUIRED", lookup: null },
			{ reason: "LOOKUP_REQUEST_LIMIT", lookup: 1 },
		]);
	},
);

it("gives a probe 15 s to read its address, whatever its kinds have", async () => {
	clock();
	for (const elapsed of [14_999, 15_000]) {
		const started = Promise.withResolvers<void>();
		const { hub, upstream } = hubFor(
			defined(async (_args, context) => {
				started.resolve();
				await new Promise((resolve) => setTimeout(resolve, elapsed));
				await read(context);
				return sizes;
			}),
		);
		const probe = outcome(hub.call("tool_probe", {}));
		await Promise.race([started.promise, probe]);
		await vi.advanceTimersByTimeAsync(elapsed);
		expect(await probe).toBe(elapsed === 14_999 ? "ok" : "TIMEOUT");
		expect(upstream.recorder.takeRequests()).toHaveLength(elapsed === 14_999 ? 1 : 0);
	}
});

it("ends the permit of a probe whose address never answers", async () => {
	clock();
	const arrived = Promise.withResolvers<void>();
	const silent = createFake(
		{
			fetch() {
				arrived.resolve();
				return new Promise<Response>(() => {});
			},
		},
		{ host: "silent.example" },
	);
	let permit = "";
	const hub = createMockHub({
		mode: "in-memory",
		plugin: raw({
			async tool_probe(_args, context, metadata) {
				permit = permitOf(metadata);
				await read(context);
				return sizes;
			},
		}),
		upstreams: [silent],
		secrets: { calendarUrl: "https://silent.example/feed.ics" },
	});
	hubs.push(hub);
	const probe = outcome(hub.call("tool_probe", {}));
	await Promise.race([arrived.promise, probe]);
	await vi.advanceTimersByTimeAsync(15_000);
	expect(await probe).toBe("TIMEOUT");
	expect(await request(hub, permit)).toBe("DENIED");
	expect(hub.host.denials.at(-1)).toMatchObject({ reason: "LOOKUP_REQUIRED", lookup: null });
	expect(silent.recorder.takeRequests()).toHaveLength(1);
});

it.each(["tool_probe", "kb.lookup"] as const)(
	"ends the permit of a %s the moment its caller cancels it",
	async (name) => {
		const caller = new AbortController();
		const running = Promise.withResolvers<void>();
		let permit = "";
		const { hub, upstream } = hubFor(
			raw({
				async [name](_args, context, metadata) {
					permit = permitOf(metadata);
					await read(context);
					running.resolve();
					return new Promise(() => {});
				},
			}),
		);
		const call = outcome(hub.call(name, calls[name].args, {}, { signal: caller.signal }));
		await Promise.race([running.promise, call]);
		caller.abort();
		const late = [await request(hub, permit), await call, await request(hub, permit)];
		expect(upstream.recorder.takeRequests()).toHaveLength(1);
		expect(late).toEqual(["DENIED", "DENIED", "DENIED"]);
		expect(hub.host.denials).toMatchObject([
			{ reason: "LOOKUP_REQUIRED", lookup: null },
			{ reason: "LOOKUP_REQUIRED", lookup: null },
		]);
	},
);

it("takes the first answer of a probe that answers twice, and its permit ends there", async () => {
	let again: (() => Promise<string[]>) | undefined;
	let late: string[] = [];
	const { hub, upstream } = hubFor(
		raw({
			async tool_probe(_args, context, metadata) {
				// The next probe is running when the first one answers again.
				if (again) {
					late = await again();
					return { ...sizes, bytes: 3 };
				}
				const permit = permitOf(metadata);
				return new Promise((answer) => {
					again = async () => {
						const outcomes = [await request(hub, permit), await outcome(read(context))];
						answer({ ...sizes, bytes: 2 });
						return outcomes;
					};
					answer({ ...sizes, bytes: 1 });
				});
			},
		}),
	);
	const answers: unknown[] = [];
	for (let probe = 0; probe < 2; probe++)
		answers.push((await hub.call("tool_probe", {})).structuredContent);
	expect(answers).toEqual([
		{ ...sizes, bytes: 1 },
		{ ...sizes, bytes: 3 },
	]);
	expect(late).toEqual(["DENIED", "DENIED"]);
	expect(upstream.recorder.takeRequests()).toEqual([]);
});

it("lets no other request use a running probe's permit, and gives tool_describe none", async () => {
	const outcomes: Record<string, unknown> = {};
	let foreign = "";
	const { hub, upstream } = hubFor(
		raw({
			async tool_probe(_args, context) {
				const unknown = Buffer.alloc(32).toString("base64url");
				outcomes.others = [];
				for (const permit of [undefined, unknown, foreign])
					(outcomes.others as string[]).push(await request(hub, permit));
				await hub.call("tool_describe", {});
				outcomes.probe = await reads(context, 4);
				return sizes;
			},
			async tool_describe(_args, context, metadata) {
				outcomes.permit = metadata[LOOKUP_PERMIT_META_KEY];
				outcomes.describe = await outcome(read(context));
				return { kinds: ["kb.lookup"] };
			},
		}),
	);
	const { hub: other } = hubFor(
		raw({
			async tool_probe(_args, _context, metadata) {
				foreign = permitOf(metadata);
				return (await hub.call("tool_probe", {})).structuredContent;
			},
		}),
	);
	expect((await other.call("tool_probe", {})).structuredContent).toEqual(sizes);
	expect(outcomes).toEqual({
		others: ["DENIED", "DENIED", "DENIED"],
		permit: undefined,
		describe: "DENIED",
		probe: ["ok", "ok", "ok", "ok"],
	});
	expect(upstream.recorder.takeRequests()).toHaveLength(4);
	expect(hub.host.denials.map(({ reason, lookup }) => [reason, lookup])).toEqual(
		Array.from({ length: 4 }, () => ["LOOKUP_REQUIRED", null]),
	);
});

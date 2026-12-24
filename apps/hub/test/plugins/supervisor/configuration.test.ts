import childProcess from "node:child_process";
import path from "node:path";
import { inspect } from "node:util";
import { HOST_FRAME_TAG, PLUGIN_BOOTSTRAP_MAX_BYTES } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { encodePluginBootstrap } from "@draftyak/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceSettings } from "../../../src/plugins/supervisor/configuration.ts";
import {
	createPluginSupervisor,
	type InstanceOptions,
	type PluginActivation,
	type PluginSupervisor,
	PluginSupervisorError,
	type SupervisedProcess,
	type SupervisorEvent,
} from "../../../src/plugins/supervisor/index.ts";
import { Instance } from "../../../src/plugins/supervisor/instance.ts";
import { launchArgv } from "../../../src/plugins/supervisor/launch.ts";
import * as memory from "../../../src/plugins/supervisor/memory.ts";
import { PluginProcess } from "../../../src/plugins/supervisor/process.ts";
import { encodePluginBootstrapFrame } from "../../../src/plugins/supervisor/tagged-wire.ts";
import { FakeClock, settle } from "../../kernel/fake-clock.ts";
import {
	canary,
	epoch,
	generation,
	type LineOptions,
	lineBundle,
	makeRoots,
	type Roots,
	recordingHost,
	ulid,
	until,
} from "../supervisor-helpers.ts";

type Config = NonNullable<InstanceOptions["config"]>;

const ID = "01JFDYTEST0000000000000000";
const SECRET = canary("config");
const EVERYTHING = {
	showHidden: true,
	getters: true,
	depth: Number.POSITIVE_INFINITY,
	maxArrayLength: null,
	maxStringLength: null,
};

/** `rest`, padded until the instance is exactly `bytes` long in the contract's canonical form. */
function sized(bytes: number, rest: Config = {}): Config {
	const used = Buffer.byteLength(canonicalize({ id: ID, config: { ...rest, pad: "" } }));
	return { ...rest, pad: "x".repeat(bytes - used) };
}

/** `levels` arrays and objects around one number, as one member of a configuration. */
function nested(levels: number): Config {
	let value: unknown = 1;
	for (let level = 0; level < levels; level++) value = level % 2 === 0 ? [value] : { value };
	return { value };
}

/** The code of a refusal, after checking that it says nothing about what was refused. */
function codeOf(error: unknown): string {
	if (!(error instanceof PluginSupervisorError)) throw error;
	expect(error.message).toBe("Plugin supervisor refused.");
	expect(error.cause).toBeUndefined();
	expect(inspect(error, EVERYTHING)).not.toContain(SECRET);
	return error.code;
}

function refusal(action: () => unknown): string | undefined {
	try {
		action();
		return undefined;
	} catch (error) {
		return codeOf(error);
	}
}

const frameOf = (options: unknown): string | undefined =>
	instanceSettings(ID, "ai-provider", options).bootstrap;

let hooks = 0;
const hook = (): never => {
	hooks++;
	throw new Error(SECRET);
};
const TRAPS = {
	get: hook,
	getOwnPropertyDescriptor: hook,
	getPrototypeOf: hook,
	has: hook,
	ownKeys: hook,
};
function revokedProxy(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}
class Account {
	readonly token = SECRET;
	toJSON = hook;
}

describe("the first frame", () => {
	it("is the contract's bootstrap frame, byte for byte", () => {
		expect(frameOf({ config: { b: [1, "ö"], a: {} } })).toBe(
			`${HOST_FRAME_TAG}{"jsonrpc":"2.0","method":"host/bootstrap","params":{"instance":` +
				`{"config":{"a":{},"b":[1,"ö"]},"id":"${ID}"}}}\n`,
		);
		const config = {
			id: "DYTEST-other",
			numbers: [0, -0, 1.5e21, -1e-7],
			nested: { null: null, yes: true, no: false, empty: [[], {}] },
			"text \n\t\"'<&": "ö 🐂 \r\n",
			...JSON.parse('{"__proto__":{"polluted":true},"constructor":1}'),
		};
		const frame = frameOf({ config });
		expect(frame).toBe(encodePluginBootstrap({ id: ID, config }));
		const message = {
			jsonrpc: "2.0",
			method: "host/bootstrap",
			params: { instance: { id: ID, config } },
		};
		expect(frame).toBe(
			encodePluginBootstrapFrame(Buffer.from(JSON.stringify(message))).toString("utf8"),
		);
	});

	it("does not exist without a configuration, and does for an empty one", () => {
		for (const options of [undefined, {}, { config: undefined }, Object.create(null)])
			expect(frameOf(options)).toBeUndefined();
		expect(frameOf({ config: {} })).toBe(encodePluginBootstrap({ id: ID, config: {} }));
	});

	const shapes: [string, Config][] = [
		["text of several bytes a letter", { text: "ö🐂".repeat(8_000) }],
		["many numbers", { list: Array.from({ length: 32_000 }, () => 0) }],
		["many empty texts", { list: Array.from({ length: 21_000 }, () => "") }],
		["many empty arrays", { list: Array.from({ length: 21_000 }, () => []) }],
		["many members", { all: Object.fromEntries(Array.from({ length: 6_000 }, (_, i) => [i, 0])) }],
	];
	for (const [name, rest] of shapes)
		it(`holds 65,536 bytes and not one more: ${name}`, () => {
			const config = sized(PLUGIN_BOOTSTRAP_MAX_BYTES, rest);
			expect(frameOf({ config })).toBe(encodePluginBootstrap({ id: ID, config }));
			const larger = sized(PLUGIN_BOOTSTRAP_MAX_BYTES + 1, rest);
			expect(refusal(() => frameOf({ config: larger }))).toBe("CONFIG_INVALID");
		});

	it("holds 4,096 members and not one more", () => {
		const members = (length: number): Config =>
			Object.fromEntries(Array.from({ length }, (_, index) => [index, 0]));
		expect(frameOf({ config: members(4_096) })).toBe(
			encodePluginBootstrap({ id: ID, config: members(4_096) }),
		);
		expect(refusal(() => frameOf({ config: members(4_097) }))).toBe("CONFIG_INVALID");
	});

	it("nests as deep as the SDK reads and no deeper", () => {
		expect(frameOf({ config: nested(30) })).toBe(
			encodePluginBootstrap({ id: ID, config: nested(30) }),
		);
		expect(() => encodePluginBootstrap({ id: ID, config: nested(31) })).toThrow();
		expect(refusal(() => frameOf({ config: nested(31) }))).toBe("CONFIG_INVALID");
	});

	it("copies a value used twice, but never expands one past the limit", () => {
		const shared = { account: "DYTEST" };
		const config = { first: shared, second: [shared, shared] };
		expect(frameOf({ config })).toBe(encodePluginBootstrap({ id: ID, config }));
		let doubled: unknown = 0;
		for (let level = 0; level < 18; level++) doubled = [doubled, doubled];
		const visits = vi.spyOn(Reflect, "ownKeys");
		try {
			expect(refusal(() => frameOf({ config: { doubled } }))).toBe("CONFIG_INVALID");
			expect(visits.mock.calls.length).toBeLessThan(PLUGIN_BOOTSTRAP_MAX_BYTES + 10);
		} finally {
			visits.mockRestore();
		}
	});

	const cycle: Record<string, unknown> = {};
	cycle.list = [cycle];
	const values: [string, () => unknown][] = [
		["undefined", () => undefined],
		["a function", () => hook],
		["a symbol", () => Symbol(SECRET)],
		["a bigint", () => 1n],
		["not a number", () => Number.NaN],
		["an infinite number", () => Number.NEGATIVE_INFINITY],
		["half a character", () => String.fromCharCode(0xd800)],
		["half a character in a name", () => ({ [String.fromCharCode(0xdc00)]: 1 })],
		["a symbol as a name", () => ({ [Symbol(SECRET)]: 1 })],
		["a hidden member", () => Object.defineProperty({}, "value", { value: SECRET })],
		["a getter", () => Object.defineProperty({}, "value", { enumerable: true, get: hook })],
		["a proxy", () => new Proxy({}, TRAPS)],
		["a proxied array", () => new Proxy([], TRAPS)],
		["a revoked proxy", revokedProxy],
		["a toJSON of its own", () => ({ toJSON: hook })],
		["an object of a class", () => new Account()],
		["inherited members", () => Object.create({ value: SECRET })],
		["a date", () => new Date(0)],
		["a map", () => new Map([[SECRET, SECRET]])],
		["bytes", () => Buffer.from(SECRET)],
		["an array with a hole", () => new Array(1)],
		["an array with a named member", () => Object.assign([1], { value: SECRET })],
		["an array with a getter", () => Object.defineProperty([1], 0, { get: hook })],
		["an array of a class", () => new (class extends Array {})()],
		["a cycle", () => cycle],
	];
	for (const [name, value] of values)
		it(`refuses ${name} without running or quoting it`, () => {
			hooks = 0;
			const configs = [{ [SECRET]: SECRET, value: value() }, { list: [SECRET, value()] }, value()];
			for (const config of configs.filter((item) => item !== undefined))
				expect(refusal(() => frameOf({ config }))).toBe("CONFIG_INVALID");
			expect(hooks).toBe(0);
		});

	it("refuses a configuration that is not an object", () => {
		for (const config of [null, true, 1, SECRET, [], [{}]])
			expect(refusal(() => frameOf({ config }))).toBe("CONFIG_INVALID");
	});

	it("refuses options that are anything but a plain record of a configuration", () => {
		hooks = 0;
		const config = { value: SECRET };
		const refused: unknown[] = [
			null,
			SECRET,
			1,
			hook,
			[],
			[config],
			new Map([["config", config]]),
			config,
			{ config, [SECRET]: 1 },
			{ config, [Symbol("config")]: 1 },
			Object.create({ config }),
			Object.defineProperty({}, "config", { value: config }),
			Object.defineProperty({}, "config", { enumerable: true, get: hook }),
			new Proxy({ config }, TRAPS),
			revokedProxy(),
		];
		for (const options of refused) expect(refusal(() => frameOf(options))).toBe("CONFIG_INVALID");
		expect(hooks).toBe(0);
	});
});

describe("a configured instance", () => {
	interface Seen {
		readonly first: string;
		readonly tagged: number;
		readonly notifications: string[];
		readonly requests: Record<string, number>;
	}
	interface Setup {
		readonly supervisor: PluginSupervisor;
		readonly activation: PluginActivation;
		readonly events: SupervisorEvent[];
	}

	let roots: Roots;
	let clock: FakeClock;
	let supervisors: PluginSupervisor[];

	beforeEach(() => {
		roots = makeRoots();
		clock = new FakeClock();
		supervisors = [];
		// Real child processes; only the per-OS memory reader has its own tests.
		vi.spyOn(memory, "createSampler").mockImplementation(() => ({
			sample: async (pids) => new Map(pids.map((pid) => [pid, 64 << 20])),
			close() {},
		}));
	});

	afterEach(async () => {
		try {
			for (const supervisor of supervisors)
				expect((await supervisor.close()).cleanupFailures).toBe(0);
			roots.cleanup();
		} finally {
			vi.restoreAllMocks();
		}
	});

	async function setup(
		line: LineOptions = {},
		onEvent: (event: SupervisorEvent) => void = () => {},
		kind: "channel" | "ai-provider" = "ai-provider",
	): Promise<Setup> {
		const events: SupervisorEvent[] = [];
		const supervisor = await createPluginSupervisor({
			dataRoot: roots.dataRoot,
			stdioRoot: roots.stdioRoot,
			host: recordingHost(),
			clock,
			onEvent: (event) => {
				events.push(event);
				onEvent(event);
			},
		});
		supervisors.push(supervisor);
		const bundle = lineBundle(path.join(roots.bundles, ulid()), line);
		const activation = await supervisor.activate(generation(bundle, { kind }), {
			epoch: epoch(),
		});
		return { supervisor, activation, events };
	}
	const channel = (): Promise<Setup> => setup({}, undefined, "channel");

	/** What the plugin process read: its first line as it came, and how many frames were the hub's. */
	async function seen(handle: SupervisedProcess): Promise<Seen> {
		return (await handle.callTool("run", { do: "count" })) as unknown as Seen;
	}

	/** The first line a process of this instance has to read. */
	const line = (id: string, config: Config): string =>
		encodePluginBootstrap({ id, config }).slice(0, -1);

	const code = (promise: Promise<unknown>): Promise<string | undefined> =>
		promise.then(() => undefined, codeOf);

	const reasons = (events: readonly SupervisorEvent[], type: SupervisorEvent["type"]): unknown[] =>
		events
			.filter((event) => event.type === type)
			.map((event) => ("reason" in event ? event.reason : undefined));

	async function tick(ms: number): Promise<void> {
		clock.advance(ms);
		await settle();
	}

	it("gets it before the handshake, once, under its own id", async () => {
		const { activation, events } = await setup();
		for (const [started, rest] of [{}, { id: ulid(), instance: { id: ulid() } }].entries()) {
			const id = ulid();
			const config = sized(PLUGIN_BOOTSTRAP_MAX_BYTES, rest);
			const handle = activation.instance(id, { config });
			expect(reasons(events, "spawned")).toHaveLength(started);
			const read = await seen(handle);
			expect(read.first).toBe(line(id, config));
			expect(read.tagged).toBe(1);
			expect(read.notifications).toEqual(["host/bootstrap"]);
			expect(read.requests["server/discover"]).toBe(1);
		}
	});

	it("reads no such frame without a configuration", async () => {
		const { activation } = await setup();
		for (const options of [undefined, {}, { config: undefined }]) {
			const read = await seen(activation.instance(ulid(), options as InstanceOptions));
			expect(JSON.parse(read.first)).toMatchObject({ method: "server/discover" });
			expect(read.tagged).toBe(0);
		}
	});

	it("hands every later process what was captured, whatever the caller changes since", async () => {
		const { activation, events } = await setup();
		const id = ulid();
		const config = { list: [1, 2], account: { name: "DYTEST-first" } };
		const expected = line(id, config);
		const options: { config: Record<string, unknown> } = { config };
		const handle = activation.instance(id, options);
		config.list.push(3);
		config.account.name = "DYTEST-later";
		options.config = { other: true };
		const check = async (): Promise<void> => {
			const read = await seen(handle);
			expect(read.first).toBe(expected);
			expect(read.tagged).toBe(1);
		};
		await check();
		expect(await code(handle.callTool("run", { do: "exit", code: 1 }))).toBe("PLUGIN_EXITED");
		await check();
		await tick(600_000);
		await until(() => reasons(events, "stopped").length === 1);
		expect(reasons(events, "stopped")).toEqual(["idle"]);
		await check();
		await handle.stop();
		await check();
		expect(reasons(events, "spawned")).toHaveLength(4);
		expect(reasons(events, "crashed")).toEqual(["exit"]);
	});

	it("shares nothing with the other instances of its activation", async () => {
		const { activation } = await setup();
		const [one, two, plain] = [ulid(), ulid(), ulid()];
		const configs = { one: { account: "DYTEST-one" }, two: { account: "DYTEST-two", more: 1 } };
		const read = await Promise.all([
			seen(activation.instance(one, { config: configs.one })),
			seen(activation.instance(two, { config: configs.two })),
			seen(activation.instance(plain)),
		]);
		expect(read[0].first).toBe(line(one, configs.one));
		expect(read[1].first).toBe(line(two, configs.two));
		expect(read.map(({ tagged }) => tagged)).toEqual([1, 1, 0]);
	});

	it("keeps its configuration while it lives and refuses another one", async () => {
		const { activation } = await setup();
		const [id, other] = [ulid(), ulid()];
		const handle = activation.instance(id, { config: { a: 1, b: [2] } });
		const again = (): void => {
			expect(activation.instance(id)).toBe(handle);
			expect(activation.instance(id, {})).toBe(handle);
			expect(activation.instance(id, { config: { b: [2], a: 1 } })).toBe(handle);
			for (const config of [{}, { a: 1 }, { a: 1, b: [2, 3] }, { a: 1, b: ["2"] }])
				expect(refusal(() => activation.instance(id, { config }))).toBe("INSTANCE_CONFLICT");
			expect(refusal(() => activation.instance(id, { config: null as never }))).toBe(
				"CONFIG_INVALID",
			);
		};
		again();
		expect((await seen(handle)).first).toBe(line(id, { a: 1, b: [2] }));
		again();
		const plain = activation.instance(other);
		expect(refusal(() => activation.instance(other, { config: {} }))).toBe("INSTANCE_CONFLICT");
		expect(activation.instance(other)).toBe(plain);
		expect((await seen(plain)).tagged).toBe(0);
	});

	it("leaves its configuration behind when it retires", async () => {
		const { activation } = await setup();
		const id = ulid();
		const first = activation.instance(id, { config: { turn: 1 } });
		await seen(first);
		const retired = first.retire();
		for (const config of [undefined, { turn: 1 }, { turn: 2 }])
			expect(refusal(() => activation.instance(id, { config } as InstanceOptions))).toBe(
				"INSTANCE_RETIRED",
			);
		expect(await retired).toEqual({ processes: 1, cleanupFailures: 0 });
		const second = activation.instance(id, { config: { turn: 2 } });
		expect((await seen(second)).first).toBe(line(id, { turn: 2 }));
		await second.retire();
		expect((await seen(activation.instance(id))).tagged).toBe(0);
	});

	it("is not made, and starts nothing, when its configuration is refused", async () => {
		const { activation, events } = await setup();
		const id = ulid();
		hooks = 0;
		const refused: unknown[] = [
			{ config: { [SECRET]: SECRET, value: undefined } },
			{ config: sized(PLUGIN_BOOTSTRAP_MAX_BYTES + 1) },
			{ config: new Proxy({}, TRAPS) },
			{ config: {}, [SECRET]: 1 },
			Object.defineProperty({}, "config", { enumerable: true, get: hook }),
		];
		for (const options of refused)
			expect(refusal(() => activation.instance(id, options as InstanceOptions))).toBe(
				"CONFIG_INVALID",
			);
		expect(refusal(() => activation.instance(SECRET, { config: {} }))).toBe("INSTANCE_INVALID");
		expect(events).toEqual([]);
		expect((await seen(activation.instance(id))).tagged).toBe(0);
		await activation.revoke("disable");
		expect(refusal(() => activation.instance(id, { config: new Proxy({}, TRAPS) }))).toBe(
			"ACTIVATION_REVOKED",
		);
		expect(hooks).toBe(0);
	});

	it("shows its configuration to the plugin only", async () => {
		const spawn = vi.spyOn(childProcess, "spawn");
		const matches = vi.spyOn(Instance.prototype, "matches");
		const { supervisor, activation, events } = await setup();
		const id = ulid();
		const handle = activation.instance(id, { config: { [SECRET]: [SECRET] } });
		expect((await seen(handle)).first).toContain(SECRET);
		const facts = await handle.callTool("run", { do: "facts" });
		expect(facts).toHaveProperty("env");
		expect(refusal(() => activation.instance(id, { config: { value: SECRET } }))).toBe(
			"INSTANCE_CONFLICT",
		);
		expect(await code(handle.callTool("run", { do: "exit", code: 1 }))).toBe("PLUGIN_EXITED");
		await handle.stop();
		expect(spawn).toHaveBeenCalledOnce();
		const instance = matches.mock.contexts[0];
		expect(instance).toBeInstanceOf(Instance);
		expect(inspect(instance, EVERYTHING)).not.toContain(SECRET);
		for (const value of [facts, events, spawn.mock.calls, handle, activation, supervisor]) {
			expect(inspect(value, EVERYTHING)).not.toContain(SECRET);
			expect(JSON.stringify(value)).not.toContain(SECRET);
		}
	});

	it("has ten seconds to take it, however large it is", async () => {
		const writes = vi.spyOn(PluginProcess.prototype, "tryWrite");
		const { activation, events } = await setup({ startup: "unread" });
		const id = ulid();
		const config = sized(PLUGIN_BOOTSTRAP_MAX_BYTES);
		const handle = activation.instance(id, { config });
		for (const attempt of [1, 2]) {
			let ended = false;
			const outcome = code(handle.callTool("run", {})).finally(() => {
				ended = true;
			});
			await until(() => reasons(events, "spawned").length === attempt);
			await tick(9_999);
			expect(ended).toBe(false);
			await tick(1);
			expect(await outcome).toBe("START_TIMEOUT");
			await until(() => reasons(events, "crashed").length === attempt);
			expect(reasons(events, "crashed").at(-1)).toBe("start-timeout");
		}
		const lines = writes.mock.calls.map(([text]) => text);
		expect(lines.filter((text) => text === `${line(id, config)}\n`)).toHaveLength(2);
		expect(lines.filter((text) => text.startsWith(HOST_FRAME_TAG))).toHaveLength(2);
		expect(lines[0]).toBe(`${line(id, config)}\n`);
	});

	it("fails its start when the plugin closes stdin without reading it", async () => {
		const spawn = vi.spyOn(childProcess, "spawn");
		const { activation, events } = await setup({ startup: "closed" });
		const handle = activation.instance(ulid(), { config: sized(PLUGIN_BOOTSTRAP_MAX_BYTES) });
		const outcome = code(handle.callTool("run", {}));
		if (process.platform === "win32") {
			// Node never closes descriptor 0 there, so the hub's end of the pipe breaks instead.
			await until(() => reasons(events, "spawned").length === 1);
			const child = spawn.mock.results[0]?.value as childProcess.ChildProcess;
			child.stdin?.destroy(new Error("write EPIPE"));
		}
		expect(await outcome).toBe("START_FAILED");
		expect(reasons(events, "crashed")).toEqual(["exit"]);
	});

	it("fails its start when the plugin dies while taking it", async () => {
		const { activation, events } = await setup({ startup: "exit-now" });
		const handle = activation.instance(ulid(), { config: sized(PLUGIN_BOOTSTRAP_MAX_BYTES) });
		expect(await code(handle.callTool("run", {}))).toBe("START_FAILED");
		expect(reasons(events, "crashed")).toEqual(["exit"]);
	});

	it("ends cleanly while its plugin has not taken it", async () => {
		const { activation, events } = await setup({ startup: "unread" });
		const handle = activation.instance(ulid(), { config: sized(PLUGIN_BOOTSTRAP_MAX_BYTES) });
		const outcome = code(handle.callTool("run", {}));
		await until(() => reasons(events, "spawned").length === 1);
		expect(await activation.revoke("disable")).toEqual({ processes: 1, cleanupFailures: 0 });
		expect(await outcome).toBe("ACTIVATION_REVOKED");
	});

	it("keeps its configuration from a process whose activation ended meanwhile", async () => {
		const writes = vi.spyOn(PluginProcess.prototype, "tryWrite");
		let revoke = (): void => {};
		const { activation } = await setup({}, (event) => {
			if (event.type === "spawned") revoke();
		});
		revoke = () => void activation.revoke("disable");
		const handle = activation.instance(ulid(), { config: { value: SECRET } });
		expect(await code(handle.callTool("run", {}))).toBe("ACTIVATION_REVOKED");
		expect(writes).not.toHaveBeenCalled();
	});

	it("tells a channel plugin its account mode, again after a crash and an idle stop", async () => {
		const { activation, events } = await channel();
		const facts = (handle: SupervisedProcess): Promise<unknown> =>
			handle.callTool("run", { do: "facts" });
		const id = ulid();
		const full = activation.instance(ulid(), { accountMode: "full" });
		const readOnly = activation.instance(id, { accountMode: "read_only", config: { a: 1 } });
		const plain = await facts(activation.instance(ulid()));
		expect(plain).toMatchObject({ args: [] });
		const { execArgv, entry } = plain as { execArgv: string[]; entry: string };
		const own = { execArgv, entry, args: ["--account-mode=read_only"] };
		expect(await facts(full)).toMatchObject({ execArgv, entry, args: ["--account-mode=full"] });
		expect(await facts(readOnly)).toMatchObject(own);
		expect((await seen(readOnly)).first).toBe(line(id, { a: 1 }));
		expect(await code(readOnly.callTool("run", { do: "exit", code: 1 }))).toBe("PLUGIN_EXITED");
		expect(await facts(readOnly)).toMatchObject(own);
		await tick(600_000);
		await until(() => reasons(events, "stopped").length === 3);
		expect(await facts(readOnly)).toMatchObject(own);
	});

	it("keeps its account mode while it lives", async () => {
		const { activation } = await channel();
		const [id, other] = [ulid(), ulid()];
		const handle = activation.instance(id, { accountMode: "full" });
		expect(activation.instance(id)).toBe(handle);
		expect(activation.instance(id, { accountMode: "full" })).toBe(handle);
		activation.instance(other);
		const changed: [string, InstanceOptions][] = [
			[id, { accountMode: "read_only" }],
			[id, { accountMode: "full", config: {} }],
			[other, { accountMode: "read_only" }],
		];
		for (const [instance, options] of changed)
			expect(refusal(() => activation.instance(instance, options))).toBe("INSTANCE_CONFLICT");
		await handle.retire();
		expect(activation.instance(id, { accountMode: "read_only" })).not.toBe(handle);
		expect(refusal(() => activation.instance(id, { accountMode: "full" }))).toBe(
			"INSTANCE_CONFLICT",
		);
	});

	it("takes no other account mode, and none for a provider", async () => {
		const { activation, events } = await channel();
		const provider = await setup();
		hooks = 0;
		const refused = ["", "FULL", "admin", "full --allow-net", "toString", 1, true, null, {}];
		refused.push(["full"], Object("full"), hook as never);
		for (const accountMode of refused)
			expect(refusal(() => activation.instance(ulid(), { accountMode } as InstanceOptions))).toBe(
				"CONFIG_INVALID",
			);
		const getter = Object.defineProperty({}, "accountMode", { enumerable: true, get: hook });
		expect(refusal(() => activation.instance(ulid(), getter))).toBe("CONFIG_INVALID");
		for (const accountMode of ["full", "read_only"] as const)
			expect(refusal(() => provider.activation.instance(ulid(), { accountMode }))).toBe(
				"CONFIG_INVALID",
			);
		expect(hooks).toBe(0);
		expect([...events, ...provider.events]).toEqual([]);
	});
});

describe("a plugin's launch arguments", () => {
	const pluginDir = path.resolve("dytest-plugin");
	const entry = path.join(pluginDir, "main.mjs");

	it("end with the entry, or with one account mode after it", () => {
		for (const dataDir of [undefined, path.resolve("dytest-data")]) {
			const plain = launchArgv(pluginDir, entry, dataDir, "SPAWN_FAILED");
			expect(plain).toHaveLength(dataDir === undefined ? 8 : 10);
			expect(plain.at(-1)).toBe(entry);
			for (const mode of ["full", "read_only"] as const)
				expect(launchArgv(pluginDir, entry, dataDir, "SPAWN_FAILED", mode)).toEqual([
					...plain,
					`--account-mode=${mode}`,
				]);
		}
	});

	it("never carry a mode this launcher does not know", () => {
		for (const mode of ["", "admin", "full --allow-net", "toString", "__proto__"])
			expect(
				refusal(() => launchArgv(pluginDir, entry, undefined, "SPAWN_FAILED", mode as never)),
			).toBe("SPAWN_FAILED");
	});
});

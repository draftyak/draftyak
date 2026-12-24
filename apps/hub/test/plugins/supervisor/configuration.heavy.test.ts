import childProcess from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { aiProviderV1 } from "@draftyak/protocol/ai-provider-v1";
import { checkPluginSurface } from "@draftyak/protocol/extension";
import { PLUGIN_BOOTSTRAP_MAX_BYTES } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createPluginSupervisor,
	type PluginActivation,
	type PluginSupervisor,
	PluginSupervisorError,
	type SupervisedProcess,
	type SupervisorEvent,
} from "../../../src/plugins/supervisor/index.ts";
import { FakeClock, settle } from "../../kernel/fake-clock.ts";
import { sdkBundle } from "../supervisor-bundles.ts";
import {
	epoch,
	generation,
	isAlive,
	lineBundle,
	makeRoots,
	type Roots,
	recordingHost,
	ulid,
	until,
} from "../supervisor-helpers.ts";

let roots: Roots;
let supervisor: PluginSupervisor | undefined;
let events: SupervisorEvent[];

beforeEach(() => {
	roots = makeRoots();
	supervisor = undefined;
	events = [];
});

afterEach(async () => {
	try {
		if (supervisor !== undefined) expect((await supervisor.close()).cleanupFailures).toBe(0);
		roots.cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

async function open(clock?: FakeClock): Promise<PluginSupervisor> {
	supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: recordingHost(),
		clock,
		onEvent: (event) => events.push(event),
	});
	return supervisor;
}

/** A real SDK provider, held to the whole provider contract before it counts as started. */
async function provider(
	source: "sdk-configured.ts" | "sdk-provider.ts",
	clock?: FakeClock,
): Promise<PluginActivation> {
	const staging = path.join(roots.base, "stage");
	mkdirSync(staging);
	const bundle = await sdkBundle(source, path.join(roots.bundles, "provider"), staging);
	return (await open(clock)).activate(
		generation(bundle, {
			pluginId: source === "sdk-provider.ts" ? "dytest-provider" : "dytest-configured",
			acceptSurface: ({ discover, tools }) =>
				checkPluginSurface(discover, tools, aiProviderV1).length === 0,
		}),
		{ epoch: epoch() },
	);
}

/** What the plugin says about the instance it was started for and the configuration it was given. */
async function answers(handle: SupervisedProcess): Promise<unknown[]> {
	const [described, listed] = [
		await handle.callTool("ai_describe", {}),
		await handle.callTool("ai_models_list", {}),
	] as { structuredContent?: { name?: string; models?: { id: string }[] } }[];
	return [
		described?.structuredContent?.name,
		listed?.structuredContent?.models?.map((model) => model.id),
	];
}

const code = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => undefined,
		(error: unknown) => (error instanceof PluginSupervisorError ? error.code : error),
	);

const count = (type: SupervisorEvent["type"], reason?: string): number =>
	events.filter(
		(event) => event.type === type && ("reason" in event ? event.reason : undefined) === reason,
	).length;

describe("an SDK plugin that serves from its configuration", () => {
	it("answers each instance from its own, again after a crash and an idle stop", async () => {
		const clock = new FakeClock();
		const activation = await provider("sdk-configured.ts", clock);
		const [one, two] = [ulid(), ulid()];
		const first = activation.instance(one, { config: { model: "dytest-one" } });
		const second = activation.instance(two, { config: { model: "dytest-two" } });
		const own = async (): Promise<void> => {
			expect(await Promise.all([answers(first), answers(second)])).toEqual([
				[`DYTEST ${one}`, ["dytest-one"]],
				[`DYTEST ${two}`, ["dytest-two"]],
			]);
		};
		await own();
		expect(await code(first.callTool("ai_probe", { model: "dytest-exit" }))).toBe("PLUGIN_EXITED");
		await own();
		clock.advance(600_000);
		await settle();
		await until(() => count("stopped", "idle") === 2);
		await own();
		expect(count("spawned")).toBe(5);
		expect(count("crashed", "exit")).toBe(1);
	}, 120_000);

	it("takes the largest and deepest configuration an instance can be given", async () => {
		const activation = await provider("sdk-configured.ts");
		const id = ulid();
		let deep: unknown = 1;
		for (let level = 0; level < 30; level++) deep = [deep];
		const config = { model: "dytest-large", deep, pad: "" };
		const used = Buffer.byteLength(canonicalize({ id, config }));
		config.pad = "x".repeat(PLUGIN_BOOTSTRAP_MAX_BYTES - used);
		expect(await answers(activation.instance(id, { config }))).toEqual([
			`DYTEST ${id}`,
			["dytest-large"],
		]);
	}, 120_000);

	it("does not start without one", async () => {
		const activation = await provider("sdk-configured.ts");
		expect(await code(activation.instance(ulid()).callTool("ai_describe", {}))).toBe(
			"START_FAILED",
		);
		expect(count("crashed", "exit")).toBe(1);
	}, 120_000);
});

describe("a plugin that does not wait for a configuration", () => {
	it("starts as before when it is given none", async () => {
		const activation = await provider("sdk-provider.ts");
		expect(await answers(activation.instance(ulid()))).toEqual(["DYTEST provider", []]);
		expect(events.map((event) => event.type)).toEqual(["spawned", "ready"]);
	}, 120_000);

	it("is disabled after dying five times while it was given one", async () => {
		const bundle = lineBundle(path.join(roots.bundles, "line"), { startup: "exit-now" });
		const activation = await (await open()).activate(generation(bundle), { epoch: epoch() });
		const handle = activation.instance(ulid(), { config: { pad: "x".repeat(65_000) } });
		for (let crash = 1; crash <= 5; crash++)
			expect(await code(handle.callTool("run", {}))).toBe("START_FAILED");
		expect(await code(handle.callTool("run", {}))).toBe("PLUGIN_DISABLED");
		expect(count("crashed", "exit")).toBe(5);
		expect(count("disabled", "crash-limit")).toBe(1);
	}, 120_000);

	it("ends at the start limit when it never reads the one it is given", async () => {
		const spawn = vi.spyOn(childProcess, "spawn");
		const bundle = lineBundle(path.join(roots.bundles, "line"), { startup: "unread" });
		const activation = await (await open()).activate(generation(bundle), { epoch: epoch() });
		const handle = activation.instance(ulid(), { config: { pad: "x".repeat(65_000) } });
		const started = performance.now();
		expect(await code(handle.callTool("run", {}))).toBe("START_TIMEOUT");
		expect(performance.now() - started).toBeGreaterThan(9_000);
		await until(() => count("crashed", "start-timeout") === 1);
		// The memory reader may be a process of its own; only a plugin runs under permissions.
		const plugins = spawn.mock.results
			.filter((_, index) => spawn.mock.calls[index]?.[1]?.includes("--permission"))
			.map(({ value }) => (value as childProcess.ChildProcess).pid as number);
		expect(plugins).toHaveLength(1);
		await until(() => plugins.every((pid) => !isAlive(pid)));
	}, 120_000);
});

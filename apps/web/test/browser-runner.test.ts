// @vitest-environment node

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { basename } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Suite, suites } from "../e2e/suites.ts";

const doubles = vi.hoisted(() => ({ build: vi.fn(), preview: vi.fn(), spawn: vi.fn() }));
vi.mock("vite", () => ({ build: doubles.build, preview: doubles.preview }));
vi.mock("node:child_process", () => ({ spawn: doubles.spawn }));

class Child extends EventEmitter {
	readonly kill = vi.fn(() => true);
	closed = false;
	close(code: number): void {
		if (this.closed) return;
		this.closed = true;
		this.emit("close", code, null);
	}
}
interface Server {
	readonly close: ReturnType<typeof vi.fn>;
	finish(): void;
}
interface Invocation {
	readonly child: Child;
	readonly args: readonly string[];
	readonly paths: readonly string[];
}
let servers: Server[];
let invocations: Invocation[];
let running: Promise<unknown> | undefined;
let originalArgv: string[];
let originalExitCode: typeof process.exitCode;
let originalSignals: Map<"SIGINT" | "SIGTERM", ReturnType<typeof process.listeners>>;

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	originalArgv = process.argv;
	originalExitCode = process.exitCode;
	originalSignals = new Map(
		["SIGINT", "SIGTERM"].map((signal) => [
			signal as "SIGINT" | "SIGTERM",
			process.listeners(signal),
		]),
	);
	process.argv = [process.execPath, "DYTEST-browser-runner", "--project=chromium"];
	process.exitCode = undefined;
	servers = [];
	invocations = [];
	running = undefined;
	doubles.build.mockImplementation(async ({ configFile }: { readonly configFile: string }) => ({
		output: [
			{ fileName: suites.find(({ vite }) => configFile.endsWith(basename(vite)))?.entry.slice(1) },
			{ fileName: "DYTEST.js" },
		],
	}));
	doubles.preview.mockImplementation(async () => {
		let done: ((error?: Error) => void) | undefined;
		const server: Server = {
			close: vi.fn((callback: (error?: Error) => void) => {
				done = callback;
			}),
			finish() {
				const callback = done;
				done = undefined;
				callback?.();
			},
		};
		servers.push(server);
		return {
			httpServer: { address: () => ({ address: "127.0.0.1", port: 32123 }), close: server.close },
		};
	});
	doubles.spawn.mockImplementation(
		(_executable: string, args: readonly string[], options: SpawnOptions) => {
			const child = new Child();
			const paths: unknown = JSON.parse(options.env?.DRAFTYAK_E2E_ALLOWED_PATHS ?? "null");
			if (!Array.isArray(paths) || paths.some((value) => typeof value !== "string"))
				throw new Error("DYTEST invalid catalogue");
			invocations.push({ child, args, paths });
			return child as unknown as ChildProcess;
		},
	);
});

async function flush(): Promise<void> {
	await turn();
	await turn();
}
function start(): Promise<unknown> {
	running = import("../e2e/run.ts");
	void running.catch(() => {});
	return running;
}
afterEach(async () => {
	// Drain only these synthetic children/servers before restoring this test process.
	for (let pass = 0; pass < 4; pass++) {
		for (const invocation of invocations) invocation.child.close(1);
		await flush();
		for (const server of servers) server.finish();
		await flush();
	}
	await running?.catch(() => {});
	try {
		for (const [signal, before] of originalSignals)
			expect(process.listeners(signal)).toEqual(before);
	} finally {
		process.argv = originalArgv;
		process.exitCode = originalExitCode;
	}
});

function select(...args: string[]): void {
	process.argv = [process.execPath, "DYTEST-browser-runner", ...args];
}
/** Expects the next test process to belong to this suite, and lets it end. */
async function finishSuite(at: number, suite: Suite, projects: string[], code = 0): Promise<void> {
	await vi.waitFor(() => expect(invocations).toHaveLength(at + 1));
	const { args = [], paths, child } = invocations[at] ?? {};
	// Nothing here may let a suite without tests pass, as Playwright's own option would.
	expect(args.slice(1).map((value) => value.replace(/^.*[\\/]/, ""))).toEqual([
		"test",
		"--config",
		basename(suite.playwright),
		...projects,
	]);
	expect(paths).toEqual(
		[suite.entry, "/DYTEST.js", ...(suite.entry === "/index.html" ? ["/"] : [])].sort(),
	);
	child?.close(code);
	await flush();
	expect(servers[at]?.close).toHaveBeenCalledTimes(1);
	expect(doubles.build).toHaveBeenCalledTimes(at + 1);
	servers[at]?.finish();
}

it("runs every suite in its order, each after the one before has ended completely", async () => {
	const run = start();
	for (const [at, suite] of suites.entries()) await finishSuite(at, suite, ["--project=chromium"]);
	await run;
	expect(process.exitCode).toBeUndefined();
	expect(doubles.build).toHaveBeenCalledTimes(suites.length);
});

it.each(suites)("runs only $name when it is named", async (suite) => {
	select(suite.name, "--project=webkit");
	const run = start();
	await finishSuite(0, suite, ["--project=webkit"]);
	await run;
	expect(process.exitCode).toBeUndefined();
	expect(doubles.build).toHaveBeenCalledTimes(1);
});

it.each([
	["inbox"],
	["--", "inbox"],
	["inbox", "--", "--project=chromium", "--project=webkit"],
	["--project=webkit", "inbox"],
])("finds the name and the projects in %j", async (...args) => {
	select(...args);
	const inbox = suites.find(({ name }) => name === "inbox");
	if (inbox === undefined) throw new Error("DYTEST missing suite");
	const run = start();
	await finishSuite(
		0,
		inbox,
		args.filter((value) => value.startsWith("--project")),
	);
	await run;
	expect(doubles.build).toHaveBeenCalledTimes(1);
});

it("passes a failing suite on and starts no other", async () => {
	const run = start();
	await finishSuite(0, suites[0] as Suite, ["--project=chromium"], 3);
	await run;
	expect(process.exitCode).toBe(3);
	expect(doubles.build).toHaveBeenCalledTimes(1);
});

it.each([[["DYTEST"]], [["inbox", "flags"]], [["inbox", "inbox"]], [["Inbox"]], [[""]]])(
	"refuses the names %j before any fixture starts",
	async (names) => {
		select(...names);
		await expect(start()).rejects.toThrow(
			`Browser tests accept one suite name: ${suites.map(({ name }) => name).join(", ")}`,
		);
		expect(doubles.build).not.toHaveBeenCalled();
		expect(doubles.spawn).not.toHaveBeenCalled();
	},
);

it("reports cancellation during the final server cleanup", async () => {
	select("review");
	const run = start();
	await vi.waitFor(() => expect(invocations).toHaveLength(1));
	invocations[0]?.child.close(0);
	await flush();
	expect(servers[0]?.close).toHaveBeenCalledTimes(1);
	const stop = process
		.listeners("SIGTERM")
		.find((listener) => !originalSignals.get("SIGTERM")?.includes(listener));
	if (!stop) throw new Error("DYTEST missing own stop callback");
	Reflect.apply(stop, process, []);
	servers[0]?.finish();
	await run;
	expect(process.exitCode).toBe(1);
});

it("retains an async spawn error until close and refuses the next fixture", async () => {
	const run = start();
	await vi.waitFor(() => expect(invocations).toHaveLength(1));
	invocations[0]?.child.emit("error", new Error("DYTEST spawn unavailable"));
	await flush();
	expect(servers[0]?.close).not.toHaveBeenCalled();
	expect(doubles.build).toHaveBeenCalledTimes(1);
	invocations[0]?.child.close(0);
	await flush();
	expect(servers[0]?.close).toHaveBeenCalledTimes(1);
	servers[0]?.finish();
	await run;
	expect(process.exitCode).toBe(1);
	expect(doubles.build).toHaveBeenCalledTimes(1);
});

it("joins the preview server after a synchronous launch failure", async () => {
	doubles.spawn.mockImplementationOnce(() => {
		throw new Error("DYTEST launch failed");
	});
	const run = start();
	const settled = vi.fn();
	void run.then(settled, settled);
	await vi.waitFor(() => expect(servers[0]?.close).toHaveBeenCalledTimes(1));
	await flush();
	expect(settled).not.toHaveBeenCalled();
	servers[0]?.finish();
	await expect(run).rejects.toThrow("Browser test process could not start");
	expect(doubles.build).toHaveBeenCalledTimes(1);
	expect(doubles.spawn).toHaveBeenCalledTimes(1);
});

it.each([
	{
		label: "missing entry",
		output: [{ fileName: "DYTEST.js" }],
		error: "Browser fixture has no expected HTML entry",
	},
	{
		label: "path with a parent segment",
		output: [{ fileName: "index.html" }, { fileName: "assets/../DYTEST.js" }],
		error: "Browser fixture emitted an invalid asset path",
	},
])(
	"refuses a build with $label before starting preview or a test process",
	async ({ output, error }) => {
		doubles.build.mockResolvedValueOnce({ output });
		await expect(start()).rejects.toThrow(error);
		expect(doubles.build).toHaveBeenCalledTimes(1);
		expect(doubles.preview).not.toHaveBeenCalled();
		expect(doubles.spawn).not.toHaveBeenCalled();
	},
);

it("joins the current child/server after interruption and starts no next fixture", async () => {
	const run = start();
	await vi.waitFor(() => expect(invocations).toHaveLength(1));
	const stop = process
		.listeners("SIGTERM")
		.find((listener) => !originalSignals.get("SIGTERM")?.includes(listener));
	if (!stop) throw new Error("DYTEST missing own stop callback");
	Reflect.apply(stop, process, []);
	expect(invocations[0]?.child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
	expect(servers[0]?.close).not.toHaveBeenCalled();
	invocations[0]?.child.close(0);
	await flush();
	servers[0]?.finish();
	await run;
	expect(process.exitCode).toBe(1);
	expect(doubles.build).toHaveBeenCalledTimes(1);
});

it.each([["--project=firefox"], ["--project=chromium", "--project=chromium"], ["--unknown"]])(
	"refuses unsupported selection %j before any fixture starts",
	async (...args) => {
		select(...args);
		await expect(start()).rejects.toThrow(
			"Browser tests accept only explicit chromium/webkit project selections",
		);
		expect(doubles.build).not.toHaveBeenCalled();
		expect(doubles.preview).not.toHaveBeenCalled();
		expect(doubles.spawn).not.toHaveBeenCalled();
	},
);

import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionLogEntry } from "../../src/extensions/registry.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { RunningHub } from "./running.ts";

/** Stands for the request that the channel is still serving when the hub stops. */
const serving = vi.hoisted(() => ({ ended: undefined as Promise<void> | undefined }));
vi.mock("../../src/lifecycle/hub-control.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/lifecycle/hub-control.ts")>();
	return {
		async openHubControl(...input: Parameters<typeof original.openHubControl>) {
			const channel = await original.openHubControl(...input);
			const close = async (): Promise<void> => {
				const closed = channel.close();
				await serving.ended;
				await closed;
			};
			return { close };
		},
	};
});

requireLoopbackNetworkGuard();
const [
	{ openNativeDeviceApi },
	{ NativeDeviceTls },
	{ assertHubSessionAdmission },
	{ nativeBinding, sessionFixture },
	{ askControl, controlKey },
	{ openFakeDevice },
	{ openRunningHub },
] = await Promise.all([
	import("../../src/api/device/context.ts"),
	import("../../src/authz/native-peer.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/control-client.ts"),
	import("../support/fake-device/client.ts"),
	import("./running.ts"),
]);

const VERSION = "0.4.0";
const STATUS = JSON.stringify({ v: 1, command: "status", input: {} });
const ANSWER = { v: 1, ok: true, result: { locked: false, version: VERSION, recovery: null } };

describe("the control channel of a running hub", { concurrent: false }, () => {
	let files: SessionFixture;
	const cleanups: Array<() => Promise<void>> = [];
	const setup = (): { run: string; key: string } => {
		files = sessionFixture("draftyak-control-start-");
		const { remove } = files;
		cleanups.push(() => remove());
		const run = path.join(files.folder, "run");
		return { run, key: path.join(run, "control.key") };
	};
	const start = async (log?: (entry: ExtensionLogEntry) => void, version: string = VERSION) => {
		const hub = await openRunningHub(files, log ? { log } : {}, version);
		cleanups.push(() => hub.close());
		return hub;
	};
	const serves = async ({ port, session }: RunningHub): Promise<void> => {
		const device = await openFakeDevice({ port, hid: session.hid });
		await device.close();
	};
	afterEach(async () => {
		serving.ended = undefined;
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("answers after the start and is gone after the stop", async () => {
		const { run, key } = setup();
		const hub = await start();
		expect(await askControl(run, STATUS)).toEqual(ANSWER);
		const { place } = controlKey(run);
		await hub.close();
		expect(existsSync(key)).toBe(false);
		await expect(once(connect(place), "connect")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("isn't needed: the hub starts and serves when it can't open, and logs only a code", async () => {
		const { key } = setup();
		await (await start()).close();
		mkdirSync(key);
		const logged: ExtensionLogEntry[] = [];
		const failing = (): never => {
			throw new Error("DYTEST the log is gone");
		};
		for (const log of [(entry: ExtensionLogEntry) => void logged.push(entry), failing]) {
			const hub = await start(log);
			await serves(hub);
			await hub.close();
		}
		expect(logged).toEqual([
			{
				module: "hub",
				level: "warn",
				action: "control.open_failed",
				refs: { code: "CONTROL_PLACE_TAKEN" },
			},
		]);
		expect(lstatSync(key).isDirectory()).toBe(true);
	});

	it("stays with the hub that has the folder when a second one starts there", async () => {
		const { run, key } = setup();
		await start();
		const before = readFileSync(key);
		await expect(start()).rejects.toMatchObject({ code: "SESSION_ACTIVE" });
		expect(readFileSync(key)).toEqual(before);
		expect(await askControl(run, STATUS)).toEqual(ANSWER);
	});

	it("takes no request once the hub stops, and holds the session for the one it serves", async () => {
		const { key } = setup();
		const hub = await start();
		const { promise, resolve } = Promise.withResolvers<void>();
		serving.ended = promise;
		const stopped = hub.close();
		expect(existsSync(key)).toBe(false);
		await vi.waitFor(() => expect(serves(hub)).rejects.toThrow(), { timeout: 15_000 });
		await settle(50);
		expect(() => assertHubSessionAdmission(hub.session)).not.toThrow();
		resolve();
		await stopped;
		expect(() => assertHubSessionAdmission(hub.session)).toThrow();
	});

	it("goes with a start that fails after it opened, and opens again with the next one", async () => {
		const { run, key } = setup();
		let opened = false;
		const listen = vi.spyOn(NativeDeviceTls.prototype, "listen");
		listen.mockImplementationOnce(async () => {
			opened = existsSync(key);
			throw new Error("DYTEST no port is left");
		});
		try {
			await expect(start()).rejects.toMatchObject({ code: "OPEN_REFUSED" });
		} finally {
			listen.mockRestore();
		}
		expect(opened).toBe(true);
		expect(existsSync(key)).toBe(false);
		await start();
		expect(await askControl(run, STATUS)).toEqual(ANSWER);
	});

	it("opens only for a start that names its version", async () => {
		const { key } = setup();
		const hub = await openRunningHub(files);
		cleanups.push(() => hub.close());
		expect(existsSync(key)).toBe(false);
		await hub.close();
		for (const version of [undefined, null, 4, Object("1.0.0")]) {
			const config = Object.freeze({ testUpstreams: false, version }) as never;
			const options = { folder: files.folder, nativeBinding, masterKey: files.key() };
			await expect(openNativeDeviceApi(options, config)).rejects.toMatchObject({
				code: "CONTEXT_OPTIONS",
			});
		}
	});
});

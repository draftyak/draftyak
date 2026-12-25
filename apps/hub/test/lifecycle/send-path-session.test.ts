import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openNativeDeviceApi } from "../../src/api/device/context.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import { EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	createNativeRuntimeState,
	nativeRuntimeStatusInTransaction,
} from "../../src/lifecycle/native-runtime-state.ts";
import { createSendPath, type SendChannel } from "../../src/lifecycle/send-path.ts";
import { type HubSession, nativeNetworkPolicy } from "../../src/lifecycle/session.ts";
import { createHubLifecycle, type HubLifecycle } from "../../src/lifecycle/state.ts";
import {
	exchange,
	type HttpReply,
	PIN,
	pairingRequest,
	prepareRouteDevices,
	request,
} from "../api/device/route-helpers.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { openFakeDevice } from "../support/fake-device/client.ts";
import { nativeBinding, type SessionFixture, sessionFixture } from "./session-helpers.ts";

const requests = vi.hoisted(() => ({
	/** The work of a request for a pairing window, which is refused after it. */
	work: undefined as ((session: HubSession) => Promise<void>) | undefined,
	/** The session can't be checked, as while its folder can't be read. */
	unchecked: false,
}));
vi.mock("../../src/lifecycle/session.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/lifecycle/session.ts")>();
	return {
		...original,
		assertHubSessionAdmission(session: unknown): void {
			if (requests.unchecked) throw new Error("DYTEST-private");
			original.assertHubSessionAdmission(session);
		},
		nativePairingWindows: async (session: HubSession) => ({
			async open() {
				await requests.work?.(session);
				throw new AuthzError("UNAVAILABLE");
			},
		}),
	};
});

let fixture: SessionFixture;
beforeEach(() => {
	Object.assign(requests, { work: undefined, unchecked: false });
	fixture = sessionFixture("draftyak-send-path-");
});
afterEach(async () => {
	await fixture.remove();
});
const openApi = (lifecycle: HubLifecycle) =>
	lifecycle.unlock(() =>
		openNativeDeviceApi(
			{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
			Object.freeze({
				testUpstreams: false,
				runtimeMode: "sidecar",
				footerPolicy: Object.freeze({ footer: "" }),
			}),
		),
	);

it("starts with the hub's own session, and its loop is reported until it ends", async () => {
	await prepareRouteDevices(fixture);
	const masterKey = fixture.key(),
		lifecycle = createHubLifecycle({ clock: systemClock }),
		session = await lifecycle.unlock(() => fixture.open({ masterKey })),
		runtime = createNativeRuntimeState(session, "sidecar"),
		scheduler = (): string =>
			session.store.write((tx) => nativeRuntimeStatusInTransaction(runtime, tx)).scheduler,
		errors: string[] = [],
		frames: (number | null)[] = [];
	expect(scheduler()).toBe("unavailable");
	expect(runtime.holds()).toBeUndefined();

	const path = createSendPath({
		session,
		masterKey,
		lifecycle,
		keepAwake: async (untilMs) => void frames.push(untilMs),
		networkPolicy: nativeNetworkPolicy(session),
		onError: (code) => errors.push(code),
	});
	runtime.adoptScheduler(path);
	expect(() => runtime.adoptScheduler(path)).toThrow();
	await expect.poll(() => path.scheduler.status().lastTickWall).not.toBeNull();
	expect(scheduler()).toBe("running");
	expect(runtime.holds()).toEqual([]);

	const lease = await lifecycle.enterMaintenance();
	path.scheduler.wake();
	await expect.poll(() => path.scheduler.status().state).toBe("paused");
	expect(scheduler()).toBe("running");
	lease.release();

	await path.close();
	expect(scheduler()).toBe("unavailable");
	expect(runtime.holds()).toBeUndefined();
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
	expect(errors).toEqual([]);
	expect(frames).toEqual([]);
});

it("waits for the owner of a new hub", async () => {
	const lifecycle = createHubLifecycle({ clock: systemClock }),
		context = await openApi(lifecycle),
		chat = vi.fn<() => SendChannel>();
	expect(() => context.startSending({ lifecycle, channels: { chat } })).toThrow(
		expect.objectContaining({ code: "SEND_PATH_NO_OWNER" }),
	);
	expect(chat).not.toHaveBeenCalled();
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

it("runs once for a device context, which ends it before the session", async () => {
	await prepareRouteDevices(fixture);
	const lifecycle = createHubLifecycle({ clock: systemClock }),
		context = await openApi(lifecycle),
		closed: string[] = [],
		{ scheduler } = context.startSending({
			lifecycle,
			channels: {
				chat: ({ store }) => ({
					sender: { send: async () => {} },
					hooks: { preclaim: async () => expect.unreachable() },
					close: () => void closed.push(store.read(() => "store open")),
				}),
			},
		});
	expect(() => context.startSending({ lifecycle })).toThrow();
	expect(scheduler.status().state).toBe("running");
	await context.close();
	expect(scheduler.status().state).toBe("stopped");
	expect(closed).toEqual(["store open"]);
	expect(() => context.startSending({ lifecycle })).toThrow();
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

it("reports the loop also when the session can't be checked while it starts", async () => {
	const { confirmed } = await prepareRouteDevices(fixture),
		lifecycle = createHubLifecycle({ clock: systemClock }),
		context = await openApi(lifecycle),
		{ port, hid } = context.endpoint,
		reported = async (): Promise<unknown> => {
			const { body } = await exchange(
				await openFakeDevice({ port, hid }, confirmed),
				request(port, "GET", "/device/v1/scheduling/outbox"),
			);
			return JSON.parse(body.toString("utf8")).scheduling.scheduler;
		};
	expect(await reported()).toBe("unavailable");
	const { scheduler } = context.startSending({
		lifecycle,
		channels: {
			chat() {
				requests.unchecked = true;
				throw new Error("DYTEST-private");
			},
		},
	});
	requests.unchecked = false;
	expect(scheduler.status().state).toBe("running");
	expect(await reported()).toBe("running");
	await context.close();
	expect(scheduler.status().state).toBe("stopped");
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

it("ticks once a device's request has settled, and only if an item or an account changed", async () => {
	const { confirmed } = await prepareRouteDevices(fixture),
		lifecycle = createHubLifecycle({ clock: systemClock }),
		context = await openApi(lifecycle),
		// The loop's own waits never end on this clock, so only a wake makes it tick again.
		clock = new FakeClock(Date.now()),
		started = clock.wall,
		{ scheduler } = context.startSending({ lifecycle, clock }),
		tickedAt = (): number | null => scheduler.status().lastTickWall,
		{ port, hid } = context.endpoint,
		send = async (bytes: Buffer, status = 200): Promise<HttpReply> => {
			clock.wall++;
			const reply = await exchange(await openFakeDevice({ port, hid }, confirmed), bytes);
			expect(reply.status).toBe(status);
			return reply;
		},
		pause = Buffer.from(JSON.stringify({ paused: true })),
		window = pairingRequest(port, Buffer.from(JSON.stringify({ role: "device", pin: PIN })));
	await expect.poll(tickedAt).toBe(started);
	const summary = await send(request(port, "GET", "/device/v1/scheduling/outbox"));
	expect(JSON.parse(summary.body.toString("utf8"))).toMatchObject({
		scheduling: { scheduler: "running" },
	});
	await send(request(port, "GET", "/device/v1/status"));
	await send(
		request(
			port,
			"POST",
			"/device/v1/sync/pause",
			["Content-Type: application/json", `Content-Length: ${pause.byteLength}`],
			pause,
		),
	);
	await send(window, 503);
	expect(tickedAt()).toBe(started);

	const written = Promise.withResolvers<void>(),
		held = Promise.withResolvers<void>();
	requests.work = async ({ store }) => {
		const database = new WorkDatabase(store);
		database.write((scope) =>
			new EventLog(database, Date.now).append(scope, {
				userId: newId(),
				accountId: newId(),
				dataClass: "slack.content",
				kind: "outbox.changed",
				ids: [newId()],
			}),
		);
		written.resolve();
		await held.promise;
	};
	const reply = send(window, 503);
	await written.promise;
	await settle();
	expect(tickedAt()).toBe(started);
	held.resolve();
	await reply;
	await expect.poll(tickedAt).toBe(clock.wall);
	await context.close();
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

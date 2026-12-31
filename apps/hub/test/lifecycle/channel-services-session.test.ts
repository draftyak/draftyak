import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openNativeDeviceApi } from "../../src/api/device/context.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import { EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { ChannelService, ChannelServiceParts } from "../../src/lifecycle/channel-services.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { createHubLifecycle, type HubLifecycle } from "../../src/lifecycle/state.ts";
import {
	exchange,
	PIN,
	pairingRequest,
	prepareRouteDevices,
	request,
} from "../api/device/route-helpers.ts";
import { settle } from "../kernel/fake-clock.ts";
import { openFakeDevice } from "../support/fake-device/client.ts";
import { nativeBinding, type SessionFixture, sessionFixture } from "./session-helpers.ts";

const requests = vi.hoisted(() => ({
	/** The work of a request for a pairing window, which is refused after it. */
	work: undefined as ((session: HubSession) => Promise<void>) | undefined,
}));
vi.mock("../../src/lifecycle/session.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/lifecycle/session.ts")>();
	return {
		...original,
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
	requests.work = undefined;
	fixture = sessionFixture("draftyak-channel-services-");
});
afterEach(async () => {
	await fixture.remove();
});
const openApi = (lifecycle: HubLifecycle) =>
	lifecycle.unlock(() =>
		openNativeDeviceApi(
			{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
			Object.freeze({ testUpstreams: false, runtimeMode: "sidecar" }),
		),
	);
const fakeChannel = (stop: ChannelService["stop"] = () => {}) => {
	const wake = vi.fn<() => void>();
	return { wake, chat: vi.fn((_parts: ChannelServiceParts): ChannelService => ({ wake, stop })) };
};

it("waits for the owner of a new hub, but not when there is nothing to run", async () => {
	const lifecycle = createHubLifecycle({ clock: systemClock });
	const context = await openApi(lifecycle);
	const { chat } = fakeChannel();
	for (let tries = 0; tries < 2; tries++)
		expect(() => context.startServices({ lifecycle, channels: { chat } })).toThrow(
			expect.objectContaining({ code: "CHANNEL_SERVICES_NO_OWNER" }),
		);
	expect(chat).not.toHaveBeenCalled();
	context.startServices({ lifecycle }).wake();
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

it("runs once for a device context, which waits for its end before the session closes", async () => {
	await prepareRouteDevices(fixture);
	const lifecycle = createHubLifecycle({ clock: systemClock });
	const context = await openApi(lifecycle);
	const ended = Promise.withResolvers<void>();
	const stopped: string[] = [];
	const { chat } = fakeChannel(async () => {
		await ended.promise;
		const { store } = chat.mock.calls[0]?.[0] ?? expect.unreachable();
		stopped.push(store.read(() => "store open"));
	});
	context.startServices({ lifecycle, channels: { chat } });
	const again = (): unknown => context.startServices({ lifecycle, channels: { chat } });
	const refused = expect.objectContaining({ code: "CONTEXT_UNAVAILABLE" });
	expect(again).toThrow(refused);
	const closing = context.close();
	await settle(20);
	expect(stopped).toEqual([]);
	ended.resolve();
	await closing;
	expect(stopped).toEqual(["store open"]);
	expect(again).toThrow(refused);
	expect(chat).toHaveBeenCalledTimes(1);
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
});

it("is woken once by a request that ends the pause or that changed an account", async () => {
	const { confirmed } = await prepareRouteDevices(fixture);
	const lifecycle = createHubLifecycle({ clock: systemClock });
	const context = await openApi(lifecycle);
	const { wake, chat } = fakeChannel();
	context.startServices({ lifecycle, channels: { chat } });
	const { port, hid } = context.endpoint;
	const send = async (bytes: Buffer, status = 200): Promise<void> => {
		const reply = await exchange(await openFakeDevice({ port, hid }, confirmed), bytes);
		expect(reply.status).toBe(status);
	};
	const pause = (paused: boolean): Promise<void> => {
		const text = Buffer.from(JSON.stringify({ paused }));
		const headers = ["Content-Type: application/json", `Content-Length: ${text.byteLength}`];
		return send(request(port, "POST", "/device/v1/sync/pause", headers, text));
	};
	const window = pairingRequest(port, Buffer.from(JSON.stringify({ role: "device", pin: PIN })));
	const woken = (): number => wake.mock.calls.splice(0).length;
	expect(woken()).toBe(1);

	await send(request(port, "GET", "/device/v1/status"));
	await send(request(port, "GET", "/device/v1/scheduling/outbox"));
	await pause(true);
	await send(window, 503);
	expect(woken()).toBe(0);
	await pause(false);
	expect(woken()).toBe(1);

	const written = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	requests.work = async ({ store }) => {
		const database = new WorkDatabase(store);
		database.write((scope) =>
			new EventLog(database, Date.now).append(scope, {
				userId: newId(),
				accountId: newId(),
				dataClass: "slack.content",
				kind: "accounts.changed",
				ids: [newId()],
			}),
		);
		written.resolve();
		await held.promise;
	};
	const reply = send(window, 503);
	await written.promise;
	await settle();
	expect(woken()).toBe(0);
	held.resolve();
	await reply;
	await expect.poll(() => wake.mock.calls.length).toBe(1);
	expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
	expect(woken()).toBe(1);
});

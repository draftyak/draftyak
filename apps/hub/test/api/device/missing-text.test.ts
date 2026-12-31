import { EventEmitter } from "node:events";
import type { TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openNativeDeviceApi } from "../../../src/api/device/context.ts";
import { fetchMissingText } from "../../../src/api/device/missing-text.ts";
import { gmailChannelService } from "../../../src/channels/gmail/service.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import type { ChannelServices } from "../../../src/lifecycle/channel-services.ts";
import { createHubLifecycle } from "../../../src/lifecycle/state.ts";
import type { HubStore } from "../../../src/store/store.ts";
import { SOCKET_WAIT } from "../../channels-gmail/connection/google-fixture.ts";
import { mailboxSetup } from "../../channels-gmail/mailbox-setup.ts";
import { page, refused, StandInGmail } from "../../channels-gmail/plugin-stand-in.ts";
import {
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../../lifecycle/session-helpers.ts";
import { openFakeDevice } from "../../support/fake-device/client.ts";
import { emailMessage } from "../../sync/apply-fixture.ts";
import { exchange, prepareRouteDevices, request } from "./route-helpers.ts";

vi.mock("@draftyak/content", async (original) => {
	const content = await original<typeof import("@draftyak/content")>();
	const { parseMailCore } = await import("@draftyak/content/mail-parser");
	return {
		...content,
		parseMailInWorker: async (...[raw, evidence]: Parameters<typeof content.parseMailInWorker>) =>
			parseMailCore(raw, evidence),
	};
});

const MISSING = { path: `/api/v1/messages/${newId()}/body`, status: 404 };
const GONE = { status: 404, body: { code: "NOT_FOUND" } };
const LATER = { status: 503, body: { code: "UNAVAILABLE" } };
const soon = (): number => performance.now() + 60_000;
const socket = (destroyed = false) =>
	Object.assign(new EventEmitter(), { destroyed }) as unknown as TLSSocket;
/** Services whose one text comes only when the wait for it ends. */
function services() {
	const open = vi.fn(
		(_id: string, signal: AbortSignal) =>
			new Promise<boolean>((resolve) => {
				if (signal.aborted) resolve(false);
				signal.addEventListener("abort", () => resolve(false), { once: true });
			}),
	);
	const opened = vi.fn<(id: string) => void>();
	return { open, opened, given: { open, opened } as unknown as ChannelServices };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the wait for a missing text", () => {
	it("is only for a message's text that wasn't found", () => {
		const { open, opened, given } = services();
		const { path } = MISSING;
		for (const asked of [
			{ path, status: 200 },
			{ path, status: 503 },
			{ path: path.replace("/body", ""), status: 404 },
			{ path: `/api/v1/conversations/${newId()}/messages`, status: 404 },
		])
			expect(fetchMissingText(given, asked, socket(), soon())).toBeUndefined();
		expect(open).not.toHaveBeenCalled();
		// The channel hears of the one that was read.
		expect(opened.mock.calls).toEqual([[path.split("/")[4]]]);
		const without = { wake() {}, watch: () => () => {}, close: async () => {} };
		for (const none of [undefined, without])
			expect(fetchMissingText(none, MISSING, socket(), soon())).toBeUndefined();
	});

	it("ends when the device leaves, or while there is still time to answer", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const { open, given } = services();
		const leaving = socket();
		const left = fetchMissingText(given, MISSING, leaving, soon());
		expect(open.mock.calls[0]?.[1].aborted).toBe(false);
		leaving.emit("close");
		await left;
		expect(leaving.listenerCount("close")).toBe(0);
		await fetchMissingText(given, MISSING, socket(true), soon());
		await fetchMissingText(given, MISSING, socket(), performance.now());
		expect(timeout.mock.calls[0]?.[0]).toBeGreaterThan(0);
		// A second less than the request has, and none once its time is up.
		expect(timeout.mock.calls[0]?.[0]).toBeLessThanOrEqual(59_000);
		expect(timeout.mock.lastCall).toEqual([0]);
	});
});

describe("a device that opens a message", () => {
	let fixture: SessionFixture;
	beforeEach(() => {
		fixture = sessionFixture("draftyak-missing-text-");
	});
	afterEach(async () => {
		await fixture.remove();
	});

	/** Starts the hub again on what is stored, for a paired device. */
	async function start(confirmed: Awaited<ReturnType<typeof prepareRouteDevices>>["confirmed"]) {
		const lifecycle = createHubLifecycle({ clock: systemClock });
		const context = await lifecycle.unlock(() =>
			openNativeDeviceApi(
				{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
				Object.freeze({ testUpstreams: false, runtimeMode: "sidecar" }),
			),
		);
		const { port, hid } = context.endpoint;
		const get = async (id: string) => {
			const device = await openFakeDevice({ port, hid }, confirmed);
			const { status, body } = await exchange(
				device,
				request(port, "GET", `/api/v1/messages/${id}/body`),
			);
			return { status, body: JSON.parse(body.toString()) };
		};
		return { lifecycle, context, get };
	}

	/** A hub whose one Gmail message has no text yet, and a paired device. */
	async function setup() {
		const { confirmed } = await prepareRouteDevices(fixture);
		const masterKey = fixture.key();
		const session = await fixture.open({ masterKey });
		const mailboxes = mailboxSetup(session, masterKey, systemClock);
		mailboxes.connect({ pluginInstanceId: mailboxes.install("channel-gmail") });
		mailboxes.close();
		await session.close();

		const { lifecycle, context, get } = await start(confirmed);
		const gmail = new StandInGmail();
		const old = emailMessage("DYTEST-m1", { internalDate: Date.now() - 10 * 86_400_000 });
		gmail.pages.push(page("gh1.p.100", [old]));
		const opened = Promise.withResolvers<HubStore>();
		context.startServices({
			lifecycle,
			channels: {
				email(parts) {
					opened.resolve(parts.store);
					return gmailChannelService({ ...parts, plugins: gmail });
				},
			},
		});
		const store = await opened.promise;
		const message = await vi.waitFor(
			() =>
				store.read((sql) => sql.get<{ id: string }>("SELECT id FROM main.content_messages")) ??
				expect.unreachable(),
			SOCKET_WAIT,
		);
		return {
			lifecycle,
			gmail,
			store,
			message,
			get: (id = message.id) => get(id),
			again: () => start(confirmed),
		};
	}

	it("gets a text that the hub fetches meanwhile, and an unknown one as before", async () => {
		const { lifecycle, get, message } = await setup();
		expect(await get(newId())).toEqual(GONE);
		const answer = await get();
		expect(answer).toMatchObject({ status: 200, body: { messageId: message.id } });
		expect(JSON.stringify(answer.body)).toContain("DYTEST text of DYTEST-m1");
		expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
	});

	it("is told to ask again later while nobody can fetch the text", async () => {
		const { lifecycle, gmail, get, again, message } = await setup();
		gmail.texts.push(refused("PERMISSION_DENIED"));
		// The second time the hub still waits after the failure, so it doesn't ask Gmail.
		expect([await get(), await get()]).toEqual([LATER, LATER]);
		expect(gmail.texts).toEqual([]);
		expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
		const idle = await again();
		expect([await idle.get(message.id), await idle.get(newId())]).toEqual([LATER, GONE]);
		await idle.lifecycle.stop("shutdown");
	});

	it("is told that a message is gone once Gmail has said so", async () => {
		const { lifecycle, gmail, get } = await setup();
		gmail.texts.push(refused("NOT_FOUND"));
		expect([await get(), await get()]).toEqual([GONE, GONE]);
		expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
	});

	it("gets nothing once its rights have ended meanwhile", async () => {
		const { lifecycle, gmail, store, get } = await setup();
		gmail.texts.push(async (call) => {
			const answer = await gmail.text(call);
			store.write((sql) =>
				sql.run("UPDATE main.devices SET revoked_at=1 WHERE revoked_at IS NULL"),
			);
			return answer;
		});
		expect(await get()).toEqual({ status: 403, body: { code: "FORBIDDEN" } });
		expect(await lifecycle.stop("shutdown")).toMatchObject({ outstanding: 0, failures: 0 });
	});
});

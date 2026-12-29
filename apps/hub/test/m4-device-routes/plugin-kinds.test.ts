import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginRelease } from "../../src/plugins/activation/release.ts";
import type { NativePluginPart } from "../../src/plugins/activation/runtime.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";
import type { TestPlugin } from "../plugins/activation/helpers.ts";
import {
	active,
	approve,
	bundlesOf,
	type Hub,
	instanceOf,
	request,
	signs,
	switchOff,
	switchOn,
} from "./plugin-hub.ts";
import { closeRunning, runHub } from "./running.ts";

requireLoopbackNetworkGuard();
const joined = vi.hoisted(() => ({
	/** Stands in for the signed release that only the packaged app has. */
	signed: undefined as ((session: unknown) => Promise<PluginRelease>) | undefined,
	/** What a second kind of plugin brings. Nothing until a test puts it there. */
	part: undefined as NativePluginPart | undefined,
}));
vi.mock("../../src/plugins/activation/release.ts", async (original) => {
	const actual = await original<typeof import("../../src/plugins/activation/release.ts")>();
	return {
		...actual,
		openNativePluginRelease: (session: unknown) =>
			(joined.signed ?? actual.openNativePluginRelease)(session),
	};
});
vi.mock("../../src/plugins/activation/runtime.ts", async (original) => {
	const actual = await original<typeof import("../../src/plugins/activation/runtime.ts")>();
	type Create = typeof actual.createNativePluginRuntime;
	return {
		...actual,
		createNativePluginRuntime: (...[session, key, proposals, log]: Parameters<Create>) =>
			actual.createNativePluginRuntime(session, key, proposals, log, {
				"ai-provider": () => joined.part,
			}),
	};
});
const { closeSessionTransport, sessionTransport } = await import("../lifecycle/session-helpers.ts");
const { native, openMailbox, serviceFixture } = await import(
	"../m4-pending-admin/service-fixture.ts"
);
const { plugin } = await import("../plugins/activation/helpers.ts");
const { recordingHost, ulid } = await import("../plugins/supervisor-helpers.ts");
const { systemClock } = await import("../../src/kernel/clock.ts");
const { nativePluginActivations } = await import("../../src/lifecycle/session.ts");
const VoidPlugin = await import("../../src/outbox/void-plugin.ts");

const mail = plugin("channel-gmail");
const drafts = plugin("ai-messages-api");

/** What the second kind's part was asked and told, and how it answers. */
function secondPart() {
	const host = recordingHost();
	const switchedOff = vi.fn<NativePluginPart["switchedOff"]>();
	const surfaceReplaced = vi.fn<NativePluginPart["surfaceReplaced"]>();
	const part = { host, switchedOff, surfaceReplaced } as unknown as NativePluginPart;
	return { part, calls: host.calls, switchedOff, surfaceReplaced };
}

const cleanups: Array<() => unknown> = [];
beforeEach(() => {
	joined.signed = signs(mail, drafts);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	Object.assign(joined, { signed: undefined, part: undefined });
});

async function start(
	bundles = bundlesOf(mail, drafts),
): Promise<{ readonly f: ServiceFixture; readonly hub: Hub }> {
	const f = await serviceFixture();
	cleanups.push(f.close, closeRunning);
	await f.retire();
	return { f, hub: await runHub(f.files, { bundles }) };
}
/** A process of the plugin that is on, and what the hub answers when it asks for something. */
async function running({ session }: Hub, { id, tool }: TestPlugin) {
	const activation = await (await nativePluginActivations(session)).start(id);
	const process = activation.instance(ulid());
	const log = { do: "host", method: "host/log", params: { level: "info", message: "DYTEST" } };
	return {
		activation,
		asks: () => process.callTool(tool, log),
	};
}
const DENIED = { answer: { error: "DENIED" } };
const ANSWERED = { answer: { result: null } };

async function mailboxOf(f: ServiceFixture, { session }: Hub) {
	const transport = await sessionTransport(session, f.files.key(), f.files.folder);
	cleanups.push(() => closeSessionTransport(transport));
	const device = await native.device(transport, f.device);
	const mailbox = openMailbox(session, f.files.key(), systemClock, transport, device);
	cleanups.push(mailbox.release);
	return mailbox;
}

it("runs both kinds of plugin side by side and switches each off alone, also after a restart", async () => {
	const { f, hub } = await start();
	for (const item of [mail, drafts]) await switchOn(hub, f.device, item);
	const mails = await running(hub, mail);
	const drafting = await running(hub, drafts);
	// A kind that nobody serves is refused, until there is something that serves it.
	expect(await drafting.asks()).toEqual(DENIED);
	const { part, calls, switchedOff } = secondPart();
	joined.part = part;
	expect(await drafting.asks()).toEqual(ANSWERED);
	// Each request reaches the part of its own kind, and here no channel has added its process.
	expect(await mails.asks()).toEqual(DENIED);
	expect(calls.splice(0)).toMatchObject([
		{ method: "host/log", context: { pluginId: drafts.id, kind: "ai-provider" } },
	]);

	const mailInstance = instanceOf(hub, mail);
	const mailbox = await mailboxOf(f, hub);
	const waiting = mailbox.propose([], mailbox.createAccount("full", mailInstance));
	await switchOff(hub, mail, 1);
	expect(mails.activation.revoked).toBe(true);
	expect(mailbox.outbox(waiting)).toMatchObject({
		state: "NEEDS_REAPPROVAL",
		stateReason: "plugin_quarantined",
	});
	const off = { pluginId: mail.id, pluginInstanceId: mailInstance, state: "disabled" };
	expect(switchedOff.mock.calls).toEqual([[off]]);
	expect(drafting.activation.revoked).toBe(false);
	expect(await drafting.asks()).toEqual(ANSWERED);

	for (const cleanup of cleanups.splice(2).reverse()) await cleanup();
	await closeRunning();
	const next = await runHub(f.files, { bundles: bundlesOf(mail, drafts) });
	switchedOff.mockClear();
	const again = await running(next, drafts);
	expect(await again.asks()).toEqual(ANSWERED);
	expect(switchedOff.mock.calls).toEqual([[off]]);
	expect(active(next, mail)).toBeUndefined();

	await switchOn(next, f.device, mail);
	const second = await mailboxOf(f, next);
	const untouched = second.propose([], second.createAccount("full", instanceOf(next, mail)));
	const draftsInstance = instanceOf(next, drafts);
	await switchOff(next, drafts, 1);
	expect(again.activation.revoked).toBe(true);
	expect(switchedOff.mock.lastCall).toEqual([
		{ pluginId: drafts.id, pluginInstanceId: draftsInstance, state: "disabled" },
	]);
	expect(second.outbox(untouched).state).toBe("PENDING_APPROVAL");
	expect((await running(next, mail)).activation.revoked).toBe(false);
});

it("tells every part of a switch-off, and keeps the plugin off until all have dealt with it", async () => {
	const { part, switchedOff } = secondPart();
	joined.part = part;
	const { f, hub } = await start();
	await switchOn(hub, f.device, mail);
	const mailbox = await mailboxOf(f, hub);
	const waiting = mailbox.propose([], mailbox.createAccount("full", instanceOf(hub, mail)));
	const failing = (): never => {
		throw new Error("DYTEST still busy");
	};
	switchedOff.mockImplementation(failing);
	await switchOff(hub, mail, 1);
	expect(mailbox.outbox(waiting).state).toBe("NEEDS_REAPPROVAL");
	const refused = { status: "503", body: { code: "UNAVAILABLE" } };
	expect(await request(hub, f.device, mail)).toEqual(refused);
	// A promise hasn't dealt with anything yet either.
	switchedOff.mockImplementation((async () => {}) as unknown as NativePluginPart["switchedOff"]);
	expect(await request(hub, f.device, mail)).toEqual(refused);

	// The other way round as well: the part after the channels' own still hears of it.
	switchedOff.mockReset();
	const channels = vi.spyOn(VoidPlugin, "stopNativePluginOutbox").mockImplementation(failing);
	cleanups.push(() => channels.mockRestore());
	expect(await request(hub, f.device, mail)).toEqual(refused);
	expect(switchedOff).toHaveBeenCalledOnce();
	channels.mockRestore();
	await switchOn(hub, f.device, mail);
});

it("tells every part of another surface in the write of its approval", async () => {
	const newer = { ...plugin(mail.id, "1.0.1"), surfaceDigest: "e".repeat(64) };
	joined.signed = signs(mail, newer);
	const { part, surfaceReplaced } = secondPart();
	joined.part = part;
	const { f, hub } = await start(bundlesOf(mail, newer));
	await switchOn(hub, f.device, mail);
	const instance = instanceOf(hub, mail);
	const mailbox = await mailboxOf(f, hub);
	const waiting = mailbox.propose([], mailbox.createAccount("full", instance));
	surfaceReplaced.mockImplementationOnce(() => {
		throw new Error("DYTEST not now");
	});
	const { body: upgrade } = await request(hub, f.device, newer, "plugin.upgrade");
	expect(await approve(hub, f.device, upgrade)).toBe("503");
	expect(mailbox.outbox(waiting).state).toBe("PENDING_APPROVAL");
	expect(active(hub, mail)?.generation).toBe(1);

	surfaceReplaced.mockImplementationOnce((sql, id) => {
		// In the same write: the new version isn't there for anybody else yet.
		expect(sql.get("SELECT generation FROM main.plugin_instances WHERE id=?", [id])).toEqual({
			generation: 2,
		});
	});
	expect(await approve(hub, f.device, upgrade)).toBe("200");
	expect(surfaceReplaced.mock.calls.map(([, id]) => id)).toEqual([instance, instance]);
	expect(mailbox.outbox(waiting).state).toBe("NEEDS_REAPPROVAL");
});

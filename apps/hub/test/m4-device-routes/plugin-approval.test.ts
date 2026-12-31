import {
	type Challenge,
	checkChallenge,
	DEVICE_API_ROUTES,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it, vi } from "vitest";
import type { ListedPlugin } from "../../src/api/list-plugins.ts";
import type { ChannelServiceParts } from "../../src/lifecycle/channel-services.ts";
import type { PluginRelease } from "../../src/plugins/activation/release.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";
import { closeRunning, runHub } from "./running.ts";
import { answer, http, reply } from "./standings.ts";

requireLoopbackNetworkGuard();
const release = vi.hoisted(() => ({
	/** Stands in for the signed release that only the packaged app has. */
	signed: undefined as ((session: unknown) => Promise<PluginRelease>) | undefined,
}));
vi.mock("../../src/plugins/activation/release.ts", async (original) => {
	const actual = await original<typeof import("../../src/plugins/activation/release.ts")>();
	return {
		...actual,
		openNativePluginRelease: (session: unknown) =>
			(release.signed ?? actual.openNativePluginRelease)(session),
	};
});
const folders = vi.hoisted(() => ({
	/** How many more of the plugins' folders are opened until one can't be. */
	failAt: 0,
	failed: 0,
}));
vi.mock("../../src/artifacts/index.ts", async (original) => {
	const actual = await original<typeof import("../../src/artifacts/index.ts")>();
	return {
		...actual,
		async canonicalDirectory(folder: unknown) {
			if (/[\\/]plugin(?:s|-data)$/.test(String(folder)) && --folders.failAt === 0) {
				folders.failed++;
				throw new Error("DYTEST folder in use");
			}
			return actual.canonicalDirectory(folder);
		},
	};
});
const { gmail: signInOf, token } = await import("../credentials/helpers.ts");
const { closeSessionTransport, sessionFixture, sessionTransport } = await import(
	"../lifecycle/session-helpers.ts"
);
const { envelope } = await import("../m4-pending-admin/fixture.ts");
const { native, openMailbox, serviceFixture } = await import(
	"../m4-pending-admin/service-fixture.ts"
);
const { plugin, settled, signedRelease } = await import("../plugins/activation/helpers.ts");
const { isAlive, ulid, until } = await import("../plugins/supervisor-helpers.ts");
const { CredentialError, CredentialRefreshError } = await import("../../src/credentials/vault.ts");
const { systemClock } = await import("../../src/kernel/clock.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { createChannelServices } = await import("../../src/lifecycle/channel-services.ts");
const Sessions = await import("../../src/lifecycle/session.ts");
const { nativeChannelHost, nativePluginActivations } = Sessions;
const { createHubLifecycle } = await import("../../src/lifecycle/state.ts");
const { activePluginInstance } = await import("../../src/plugins/activation/index.ts");
const { RETRY_PAUSE_MS } = await import("../../src/plugins/activation/runtime.ts");
const { PluginHostRefusal } = await import("../../src/plugins/supervisor/index.ts");
const { HubStore } = await import("../../src/store/store.ts");

const gmail = plugin();
const bundles = [{ id: gmail.id, package: { ...gmail.bundle.lock } }];
const cleanups: Array<() => unknown> = [];
/** Closes what was opened since there were `kept` things to close, newest first. */
async function closeSince(kept: number): Promise<void> {
	for (const cleanup of cleanups.splice(kept).reverse()) await cleanup();
}
afterEach(async () => {
	release.signed = undefined;
	await closeSince(0);
});

type Hub = Awaited<ReturnType<typeof runHub>>;
/** The product's own device API over a folder with one confirmed desktop. */
async function start(
	options?: Parameters<typeof runHub>[1],
): Promise<{ readonly f: ServiceFixture; readonly hub: Hub }> {
	const f = await serviceFixture();
	cleanups.push(f.close, closeRunning);
	await f.retire();
	return { f, hub: await runHub(f.files, options) };
}
function bytesFor({ port }: Hub, route: string, body?: unknown, id = ""): string {
	const found = DEVICE_API_ROUTES.find((row) => row.id === route);
	if (!found) throw new Error("DYTEST route missing");
	const text = body === undefined ? "" : canonicalize(body);
	return http(port, found.method, found.path.replace("<id>", id), [], text);
}
type Asked = [route: string, body?: unknown, id?: string];
/** One request on a connection of its own. */
async function ask<T>(hub: Hub, device: TestDevice, ...asked: Asked): Promise<T> {
	const { status, body } = await reply(hub.port, device, bytesFor(hub, ...asked));
	expect([status, body]).toEqual(["200", expect.any(String)]);
	return JSON.parse(body) as T;
}
const statusOf = (hub: Hub, device: TestDevice, ...asked: Asked): Promise<string> =>
	answer(hub.port, device, bytesFor(hub, ...asked));
const installing = (ids: readonly string[]) => ({ kind: "plugin.install", ids });
/** The plugin as the desktop's screen gets it. */
async function listed(hub: Hub, device: TestDevice): Promise<ListedPlugin | undefined> {
	const { body } = await reply(hub.port, device, http(hub.port, "GET", "/api/v1/plugins"));
	return (JSON.parse(body) as { plugins?: ListedPlugin[] }).plugins?.[0];
}
/** The same once the screen has a version to review; nobody asks the hub to unpack it. */
const offered = (hub: Hub, device: TestDevice): Promise<ListedPlugin> =>
	vi.waitFor(
		async () => {
			const plugin = await listed(hub, device);
			if (!plugin?.candidate) throw new Error("DYTEST nothing to review");
			return plugin;
		},
		{ timeout: 10_000 },
	);
/** The owner's way from the request to the approved version. */
async function approve(hub: Hub, device: TestDevice, asked: ReturnType<typeof installing>) {
	const { id } = await ask<{ id: string }>(hub, device, "new-operation", asked);
	const review = await ask<OperationReview>(hub, device, "operation-review", undefined, id);
	const wanted = { kind: "admin.v1", id } as const;
	const challenge = await ask<Challenge>(hub, device, "challenge", wanted);
	const facts = { hub: hub.session.hid, device: native.idOf(device) };
	expect(checkChallenge(challenge, review, wanted, facts)).toBe(true);
	const signed = envelope(challenge, device);
	expect(await ask(hub, device, "admin", signed)).toEqual(wanted);
	return { review, signed };
}
/** The owner's way from the list to the switched-on plugin, and a process of it. */
async function switchOn(hub: Hub, device: TestDevice) {
	const { session } = hub;
	const { id: registryId, versionId, candidate, state } = await offered(hub, device);
	expect([state, candidate]).toEqual(["available", { versionId, version: gmail.version }]);
	const activations = await nativePluginActivations(session);
	expect(await settled(activations.start(gmail.id))).toEqual({ code: "inactive" });

	const { review, signed } = await approve(hub, device, installing([registryId, versionId]));
	expect(review).toMatchObject({
		kind: "plugin.install",
		subject: { pluginId: gmail.id, from: null, to: { versionId, version: gmail.version } },
	});
	expect(await statusOf(hub, device, "admin", signed)).toBe("409 CHALLENGE_INVALID");
	expect(await listed(hub, device)).toMatchObject({ versionId, state: "enabled", candidate: null });

	const activation = await activations.start(gmail.id);
	const process = activation.instance(ulid());
	const run = (args: Record<string, unknown>) => process.callTool(gmail.tool, args);
	const { pid } = (await run({ do: "facts" })) as { pid: number };
	expect(isAlive(pid)).toBe(true);
	return { activations, activation, process, run, pid };
}

/** What a channel's service of this hub gets. */
function channelParts(f: ServiceFixture, { session }: Hub): ChannelServiceParts {
	const parts: ChannelServiceParts[] = [];
	const services = createChannelServices({
		session,
		masterKey: f.files.key(),
		lifecycle: createHubLifecycle({ clock: systemClock }),
		channels: {
			email(given) {
				parts.push(given);
				return { wake() {}, stop() {} };
			},
		},
	});
	cleanups.push(() => services.close());
	return parts[0] ?? expect.unreachable();
}

/** The device's connection to the session, for what it does without the listener. */
async function mailboxOf(f: ServiceFixture, { session }: Hub) {
	const transport = await sessionTransport(session, f.files.key(), f.files.folder);
	cleanups.push(() => closeSessionTransport(transport));
	const device = await native.device(transport, f.device);
	const mailbox = openMailbox(session, f.files.key(), systemClock, transport, device);
	cleanups.push(mailbox.release);
	return mailbox;
}
const instanceOf = ({ session }: Hub) =>
	session.store.read((db) => activePluginInstance(db, gmail.id)) ?? expect.unreachable();
const fullAccount = (accountId: string) =>
	({ accountId, generation: 1, accountMode: "full", profile: "gmail-v1" }) as const;
/** Without the owner's approval this is misuse. */
const send = {
	method: "POST",
	url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
	headers: [["content-type", "application/json"]],
	body: { base64: Buffer.from('{"raw":"RFlURVNU"}').toString("base64url") },
};

it("turns a plugin on with the owner's PIN, and stops its messages when it goes off", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	const { f, hub } = await start({ bundles });
	const { session } = hub;
	const { activations, activation, process, run, pid } = await switchOn(hub, f.device);
	const { pluginInstanceId } = instanceOf(hub);

	const kept = cleanups.length;
	const mailbox = await mailboxOf(f, hub);
	const accountId = mailbox.createAccount("full", pluginInstanceId);
	const mine = mailbox.propose([], accountId);
	const other = mailbox.propose();

	const set = { method: "host/kv.set", params: { key: "cursor", value: "7" } };
	const get = { method: "host/kv.get", params: { key: "cursor" } };
	// No channel has said yet which account this process is for.
	expect(await run({ do: "host", ...set })).toEqual({ answer: { error: "DENIED" } });
	// After a restore the channels start before the owner has confirmed the desktop.
	const unconfirmed = vi.spyOn(Sessions, "nativeChannelHost").mockImplementation(() => {
		throw new Error("DYTEST not confirmed");
	});
	const { plugins } = channelParts(f, hub);
	await expect(plugins.start(gmail.id)).rejects.toThrow("DYTEST");
	unconfirmed.mockRestore();
	expect(await plugins.start(gmail.id)).toBe(activation);
	const changed = vi.fn(async () => undefined);
	const steps: string[] = [];
	let serving = false;
	plugins.attach({
		process,
		...fullAccount(accountId),
		credential: newId(),
		admit({ url }) {
			steps.push("admit");
			if (!url.endsWith("/profile")) throw new PluginHostRefusal("TOO_LARGE");
		},
		serves() {
			steps.push("serves");
			return serving;
		},
		changed,
	});
	expect(await run({ do: "host", ...set })).toEqual({ answer: { result: null } });
	expect(await run({ do: "host", ...get })).toEqual({ answer: { result: { value: "7" } } });
	await run({ do: "host", method: "host/changed", params: {} });
	expect(changed).toHaveBeenCalledOnce();

	// The channel decides about each read that the hub allows, and may take that back.
	const read = (path: string, more: object = {}) => {
		const url = `https://gmail.googleapis.com/gmail/v1/users/me/${path}`;
		return run({
			...{ do: "host", method: "host/fetch" },
			params: { method: "GET", url, headers: [], ...more },
		});
	};
	expect(await read("labels")).toEqual({ answer: { error: "TOO_LARGE" } });
	expect(await read("profile", { saveAs: "blob" })).toEqual({ answer: { error: "UNSUPPORTED" } });
	expect(steps.splice(0)).toEqual(["admit"]);
	expect(await read("profile")).toEqual({ answer: { error: "DENIED" } });
	expect(steps).toEqual(["admit", "serves"]);
	serving = true;

	// Misuse quarantines the plugin. The channel isn't asked about it.
	await expect(run({ do: "host", method: "host/fetch", params: send })).rejects.toThrow();
	expect(activation.revoked).toBe(true);
	expect(session.store.read((db) => activePluginInstance(db, gmail.id))).toBeUndefined();
	const stateOf = (item: string) => {
		const { state, stateReason } = mailbox.outbox(item);
		return [state, stateReason];
	};
	expect(stateOf(mine)).toEqual(["NEEDS_REAPPROVAL", "plugin_quarantined"]);
	expect(stateOf(other)).toEqual(["PENDING_APPROVAL", null]);
	await until(() => !isAlive(pid));
	expect(await settled(activations.start(gmail.id))).toEqual({ code: "inactive" });
	expect(await offered(hub, f.device)).toMatchObject({
		state: "quarantined",
		candidate: { version: gmail.version },
	});

	// The next start stops what was still waiting then, without being asked for anything.
	const late = mailbox.propose([], accountId);
	expect(stateOf(late)).toEqual(["PENDING_APPROVAL", null]);
	await closeSince(kept);
	await closeRunning();
	const { store } = (await runHub(f.files, { bundles })).session;
	const row = () =>
		store.read((db) =>
			db.get<{ state: string }>("SELECT state FROM main.outbox WHERE id=?", [late]),
		);
	await until(() => row()?.state === "NEEDS_REAPPROVAL");
});

it("turns a plugin on again past a damaged message, which stays as it is", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	const { f, hub } = await start({ bundles });
	const { store } = hub.session;
	const { activations } = await switchOn(hub, f.device);
	const mailbox = await mailboxOf(f, hub);
	const accountId = mailbox.createAccount("full", instanceOf(hub).pluginInstanceId);
	const damaged = mailbox.propose([], accountId);
	const other = mailbox.propose([], accountId);
	store.write((tx) => tx.run("UPDATE main.outbox SET mac=? WHERE id=?", ["0".repeat(64), damaged]));
	const states = () =>
		[damaged, other].map((id) =>
			store.read((db) => db.get("SELECT state FROM main.outbox WHERE id=?", [id])),
		);
	const stopped = [{ state: "PENDING_APPROVAL" }, { state: "NEEDS_REAPPROVAL" }];

	activations.write((scope) => activations.disable(scope, gmail.id, 1));
	expect(states()).toEqual(stopped);
	const { id: registryId, versionId } = await offered(hub, f.device);
	await approve(hub, f.device, installing([registryId, versionId]));
	expect(instanceOf(hub).generation).toBe(3);
	expect(states()).toEqual(stopped);
});

it("stops a plugin's messages when a version with another surface is approved", async () => {
	const newer = { ...plugin(gmail.id, "1.0.1"), surfaceDigest: "e".repeat(64) };
	release.signed = async (session) => {
		const first = await signedRelease(session, gmail);
		const second = await signedRelease(session, newer);
		const of = (version: string) => (version === newer.version ? second : first);
		return {
			...first,
			archive: (id, version) => of(version).archive(id, version),
			check: (id, version) => of(version).check(id, version),
		};
	};
	const { f, hub } = await start({
		bundles: [...bundles, { id: newer.id, package: { ...newer.bundle.lock } }],
	});
	const { activations } = await switchOn(hub, f.device);
	const mailbox = await mailboxOf(f, hub);
	const mine = mailbox.propose([], mailbox.createAccount("full", instanceOf(hub).pluginInstanceId));
	const other = mailbox.propose();
	const { registryId, versionId } = await activations.stage(newer.id, newer.version);
	expect(mailbox.outbox(mine).state).toBe("PENDING_APPROVAL");
	await approve(hub, f.device, { kind: "plugin.upgrade", ids: [registryId, versionId] });
	expect(mailbox.outbox(mine)).toMatchObject({
		state: "NEEDS_REAPPROVAL",
		stateReason: "plugin_quarantined",
	});
	expect(mailbox.outbox(other).state).toBe("PENDING_APPROVAL");
});

it("stops a mailbox's messages when a read of its plugin finds the sign-in refused", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	const { f, hub } = await start({ bundles });
	await switchOn(hub, f.device);
	const mailbox = await mailboxOf(f, hub);
	const { pluginInstanceId } = instanceOf(hub);
	const { vault } = nativeChannelHost(hub.session);
	const items: string[] = [];
	for (const failure of ["temporary", "invalid_grant"] as const) {
		const owner = signInOf(mailbox.createAccount("full", pluginInstanceId));
		items.push(mailbox.propose([], owner.ownerId));
		const reference = hub.session.store.write((tx) =>
			vault.createInTransaction(tx, owner, token()),
		);
		const refresh = async () => {
			throw new CredentialRefreshError(failure);
		};
		await expect(
			vault.withCredential(reference, owner, { requestClass: "read", refresh }, () => undefined),
		).rejects.toThrow(CredentialError);
	}
	expect(items.map(mailbox.outbox).map(({ state, stateReason }) => [state, stateReason])).toEqual([
		["PENDING_APPROVAL", null],
		["NEEDS_REAPPROVAL", "credential_lost"],
	]);
});

it("keeps a plugin off that misused its access while that couldn't be saved", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	let failing = false;
	const wallMs = (): number => {
		if (failing) throw new Error("DYTEST no time");
		return systemClock.wallMs();
	};
	const { f, hub } = await start({ bundles, clock: { ...systemClock, wallMs } });
	const { activations, activation, process, run, pid } = await switchOn(hub, f.device);
	const kept = cleanups.length;
	const mailbox = await mailboxOf(f, hub);
	const accountId = mailbox.createAccount("full", instanceOf(hub).pluginInstanceId);
	nativeChannelHost(hub.session).processes.add({
		process,
		...fullAccount(accountId),
		credential: newId(),
		changed: async () => undefined,
	});
	failing = true;
	await expect(run({ do: "host", method: "host/fetch", params: send })).rejects.toThrow();
	expect(activation.revoked).toBe(true);
	await until(() => !isAlive(pid));
	expect(await settled(activations.start(gmail.id))).toEqual({ code: "unavailable" });
	expect(instanceOf(hub).generation).toBe(1);

	// The next start knows only what the database holds.
	failing = false;
	await closeSince(kept);
	await closeRunning();
	const next = await runHub(f.files, { bundles });
	const { start: again } = await nativePluginActivations(next.session);
	expect(await settled(again(gmail.id))).toEqual({ code: "inactive" });
});

it("offers the app's plugins after the very first set-up, without another start", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	const files = sessionFixture("draftyak-plugin-setup-");
	cleanups.push(files.remove, closeRunning);
	const key = files.key();
	const session = await files.open({ masterKey: key });
	const transport = await sessionTransport(session, key, files.folder);
	const desktop = await native.device(transport);
	native.admit(transport, desktop);
	await closeSessionTransport(transport);
	await session.close();

	const hub = await runHub(files, { bundles });
	expect(await listed(hub, desktop)).toBeUndefined();
	expect(await ask(hub, desktop, "bootstrap", { pin: native.PIN })).toMatchObject({
		confirmed: true,
	});
	expect(await offered(hub, desktop)).toMatchObject({
		pluginId: gmail.id,
		state: "available",
		candidate: { version: gmail.version },
	});
});

it("starts and answers without a signed release, and refuses to switch plugins on", async () => {
	const { f, hub } = await start();
	const asked = installing([newId(), newId()]);
	for (const kind of ["plugin.install", "plugin.upgrade"])
		expect(await statusOf(hub, f.device, "new-operation", { ...asked, kind })).toBe(
			"400 INVALID_REQUEST",
		);
	const account = { kind: "account.mode-full", ids: [newId()] };
	expect(await statusOf(hub, f.device, "new-operation", account)).toBe("404 NOT_FOUND");
	expect((await reply(hub.port, f.device, bytesFor(hub, "status"))).status).toBe("200");
});

it("opens the plugins at a later request when that failed, and closes them with the hub", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	let passed = 0;
	const clock = { ...systemClock, monotonicMs: () => systemClock.monotonicMs() + passed };
	const lines: string[] = [];
	const log = ({ action }: { readonly action: string }) => {
		if (action.startsWith("plugins.")) lines.push(action);
	};
	Object.assign(folders, { failAt: 1, failed: 0 });
	const { f, hub } = await start({ bundles, clock, log });
	const asked = installing([newId(), newId()]);
	await until(() => folders.failed === 1);
	// First the installer failed, then the plugin list does and the supervisor.
	for (const failed of [1, 2]) {
		folders.failAt = failed + 1;
		expect(await statusOf(hub, f.device, "new-operation", asked)).toBe("503 UNAVAILABLE");
		expect(folders).toEqual({ failAt: failed + 1, failed });
		passed += RETRY_PAUSE_MS;
		expect(await statusOf(hub, f.device, "new-operation", asked)).toBe("503 UNAVAILABLE");
		expect(folders.failed).toBe(failed + 1);
	}
	expect((await reply(hub.port, f.device, bytesFor(hub, "status"))).status).toBe("200");
	passed += RETRY_PAUSE_MS;
	expect(await statusOf(hub, f.device, "new-operation", asked)).toBe("404 NOT_FOUND");
	expect(lines.splice(0)).toEqual(["plugins.open_failed"]);

	// What answers the plugins is built for the first request, and tried again in the same way.
	hub.session.store.write((tx) =>
		tx.run(
			"INSERT INTO main.native_send_attempts(id,outbox_id,ticket_id,payload,body,state,updated_at,audit_seq,mac) VALUES(?,?,?,'{}',x'00','SENDING',1,1,?)",
			[newId(), newId(), newId(), "0".repeat(64)],
		),
	);
	const { activation, pid, run } = await switchOn(hub, f.device);
	const denied = { answer: { error: "DENIED" } };
	const get = { do: "host", method: "host/kv.get", params: { key: "cursor" } };
	const unlock = vi.spyOn(HubStore.prototype, "assertMasterKey").mockImplementation(() => {
		throw new Error("DYTEST locked");
	});
	// A plugin hears the same of every fault as of a missing right.
	expect(await run(get)).toEqual(denied);
	const tried = unlock.mock.calls.length;
	expect(tried).toBeGreaterThan(0);
	expect(await run(get)).toEqual(denied);
	expect(unlock).toHaveBeenCalledTimes(tried);
	unlock.mockRestore();
	expect(lines.splice(0)).toEqual(["plugins.host_failed"]);
	passed += RETRY_PAUSE_MS;
	expect(await run(get)).toEqual(denied);
	expect(lines).toEqual(["plugins.attempt_damaged"]);

	const { vault, tickets } = nativeChannelHost(hub.session);
	const drain = vi.spyOn(vault, "drain");
	const destroy = vi.spyOn(tickets, "destroy");
	await closeRunning();
	expect(activation.revoked).toBe(true);
	expect(drain).toHaveBeenCalledBefore(destroy);
	expect(destroy).toHaveBeenCalledOnce();
	await until(() => !isAlive(pid));
});

it("opens the plugins again when their list is asked for after that failed", async () => {
	release.signed = (session) => signedRelease(session, gmail);
	let passed = 0;
	const clock = { ...systemClock, monotonicMs: () => systemClock.monotonicMs() + passed };
	Object.assign(folders, { failAt: 1, failed: 0 });
	const { f, hub } = await start({ bundles, clock });
	await until(() => folders.failed === 1);
	expect(await listed(hub, f.device)).toBeUndefined();
	passed += RETRY_PAUSE_MS;
	expect(await offered(hub, f.device)).toMatchObject({ pluginId: gmail.id, state: "available" });
});

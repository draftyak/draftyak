import { afterEach, describe, expect, it } from "vitest";
import { PluginList } from "../../../web/src/desktop/desktop-records.ts";
import { nativeHttpResponseBytes } from "../../src/api/native-http.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../../src/api/router.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { advanceEpochForRestore } from "../../src/identity/devices.ts";
import type { WorkDatabase } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import { nativePluginInputs } from "../../src/lifecycle/native-session-context.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { recordInstance } from "../../src/plugins/activation/instances.ts";
import { inventoryDigest } from "../../src/plugins/activation/review.ts";
import type { PluginRecord, PluginRegistry } from "../../src/plugins/registry/index.ts";
import {
	bootstrap,
	device,
	idOf,
	type NativeFixture,
	owner as ownerOf,
	type TestDevice,
} from "../authz/native-fixture.ts";
import {
	closeSessionTransport,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";
import { type Bundle, bundle, manifest } from "../plugins/installer-fixtures.ts";

const PATH = "/api/v1/plugins";
const SURFACE = "b".repeat(64);
const gmail = bundle();
const newer = bundle("channel-gmail", { version: "1.0.1" });
const slack = bundle("channel-slack");
const messages = bundle("ai-messages-api");
const decoder = new TextDecoder();

interface Hub {
	readonly fixture: SessionFixture;
	readonly session: HubSession;
	readonly transport: NativeFixture;
	readonly desktop: TestDevice;
	readonly api: NativeApiRouter;
}
const fixtures: SessionFixture[] = [];
const transports: NativeFixture[] = [];
afterEach(async () => {
	for (const transport of transports.splice(0)) await closeSessionTransport(transport);
	for (const fixture of fixtures.splice(0)) await fixture.remove();
});

/** The hub's own session on a release with these plugins, an owner and the owner's desktop. */
async function open(bundles: readonly Bundle[], earlier?: Hub): Promise<Hub> {
	const fixture = earlier?.fixture ?? sessionFixture("draftyak-plugin-list-");
	if (!earlier) fixtures.push(fixture);
	const masterKey = fixture.key();
	const session = await fixture.open({
		masterKey,
		bundles: bundles.map(({ id, lock }) => ({ id, package: { ...lock } })),
	});
	const transport = await sessionTransport(session, masterKey, fixture.folder);
	transports.push(transport);
	const desktop = earlier ? await device(transport, earlier.desktop) : await bootstrap(transport);
	return { fixture, session, transport, desktop, api: createNativeApiRouter(session) };
}
/** The same hub, started again by an app release with these plugins. */
async function update(hub: Hub, bundles: readonly Bundle[]): Promise<Hub> {
	await closeSessionTransport(hub.transport);
	transports.splice(transports.indexOf(hub.transport), 1);
	await hub.session.close();
	return open(bundles, hub);
}

function call(
	{ api }: Hub,
	peer: NativeDevicePeer,
	method = "GET",
	path = PATH,
	sent?: Uint8Array,
) {
	const { status, body } = api.dispatch(peer, method, path, sent);
	return { status, body: JSON.parse(decoder.decode(body)) as unknown };
}
const refusal = (status: number, code: string) => ({ status, body: { code } });
/** The list as the desktop's screen reads it: its own schema takes the answer as it is. */
function rows(hub: Hub): PluginList["plugins"] {
	const { status, body } = call(hub, hub.desktop.peer);
	expect(status).toBe(200);
	const list = PluginList.parse(body);
	expect(list).toEqual(body);
	return list.plugins;
}
const brief = (hub: Hub) =>
	rows(hub).map(({ pluginId, version, state, candidate }) => [
		pluginId,
		version,
		state,
		candidate?.version ?? null,
	]);

const reserve = (registry: PluginRegistry, item: Bundle) =>
	registry.reserveBundledCandidate(
		item.id,
		item.lock.version,
		item.archive,
		registry.selection(item.id)?.generation ?? 0,
	);
const databaseOf = ({ session }: Hub): WorkDatabase => nativePluginInputs(session).database;
/** What an applied approval writes: the registry's next selection and the instance's record. */
async function approve(
	hub: Hub,
	registry: PluginRegistry,
	item: Bundle,
	artifactDigest?: string,
): Promise<PluginRecord> {
	const { id, lock } = item;
	const candidate = registry.findCandidate(id, lock.version) ?? (await reserve(registry, item));
	const database = databaseOf(hub);
	return database.write((scope) => {
		const selected = registry.selectCandidate(scope, candidate);
		recordInstance(database.sql(scope), {
			pluginId: id,
			registryId: selected.id,
			versionId: selected.versionId,
			epoch: selected.epoch,
			generation: selected.generation,
			artifactDigest: artifactDigest ?? inventoryDigest(selected),
			surfaceDigest: SURFACE,
			reviewDigest: "c".repeat(64),
			operationId: newId(),
			at: Date.now(),
		});
		return selected;
	});
}
/** Another of the owner's devices, confirmed in the current epoch with these rights. */
async function addDevice(
	{ session, transport, desktop }: Hub,
	preset: "desktop" | "mobile" | "cli",
	capabilities: number,
): Promise<TestDevice> {
	const client = await device(transport);
	client.id = newId();
	const { epoch } = session.devices.currentState();
	const [via, by] = {
		desktop: ["recovery", null],
		mobile: ["approver", idOf(desktop)],
		cli: ["cli", null],
	}[preset] as [string, string | null];
	session.store.write((sql) =>
		sql.run(
			"INSERT INTO main.devices(id,user_id,role,name,spki_sha256,approval_key,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_by,confirmed_at) VALUES(?,?,'device','DYTEST other',?,?,'pairing',?,1,?,?,?,?,?,1)",
			[
				idOf(client),
				ownerOf(transport),
				client.transportSpkiSha256,
				client.signingKey,
				epoch,
				capabilities,
				epoch,
				via,
				preset,
				by,
			],
		),
	);
	return client;
}

describe("the plugin list", { concurrent: false }, () => {
	it("shows what a version that was never installed would get", async () => {
		const hub = await open([gmail, slack, messages]);
		const registry = await hub.session.plugins();
		expect(rows(hub)).toEqual([]);
		const provider = await reserve(registry, messages);
		const channel = await reserve(registry, gmail);
		const { digests } = channel.installed;
		expect(digests.send).toMatch(/^[0-9a-f]{64}$/);
		expect(rows(hub)).toEqual([
			{
				id: channel.registryId,
				pluginId: "channel-gmail",
				kind: "channel",
				versionId: channel.versionId,
				version: "1.0.0",
				state: "available",
				restored: false,
				trust: "first-party",
				runtime: "node",
				isolation: "standard",
				dataClasses: ["gmail.content"],
				egress: {
					profile: "gmail-v1",
					hosts: ["gmail.googleapis.com", "www.googleapis.com"],
					access: ["read", "organize", "send"],
				},
				digests: { package: gmail.lock.integrity, ...digests, surface: null },
				candidate: { versionId: channel.versionId, version: "1.0.0" },
			},
			{
				id: provider.registryId,
				pluginId: "ai-messages-api",
				kind: "ai-provider",
				versionId: provider.versionId,
				version: "1.0.0",
				state: "available",
				restored: false,
				trust: "first-party",
				runtime: "node",
				isolation: "standard",
				dataClasses: ["draft.content"],
				egress: { profile: "messages-api-v1", hosts: [], access: [] },
				digests: {
					package: messages.lock.integrity,
					...provider.installed.digests,
					send: null,
					surface: null,
				},
				candidate: { versionId: provider.versionId, version: "1.0.0" },
			},
		]);
	});

	it("shows only an approved version as enabled, and an update beside it", async () => {
		const hub = await open([gmail, newer]);
		const registry = await hub.session.plugins();
		const { id } = await reserve(registry, gmail).then((candidate) =>
			databaseOf(hub).write((scope) => registry.selectCandidate(scope, candidate)),
		);
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", "staged", null]]);
		const { versionId } = await approve(hub, registry, gmail);
		expect(rows(hub)).toMatchObject([
			{ id, versionId, state: "enabled", digests: { surface: SURFACE }, candidate: null },
		]);

		// The version that is on is never one to review, even when it was reserved again.
		await reserve(registry, gmail);
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", "enabled", null]]);
		const update = await reserve(registry, newer);
		expect(rows(hub)).toMatchObject([
			{ id, versionId, candidate: { versionId: update.versionId, version: "1.0.1" } },
		]);
		await approve(hub, registry, newer);
		expect(rows(hub)).toMatchObject([
			{ id, versionId: update.versionId, version: "1.0.1", state: "enabled", candidate: null },
		]);
	});

	it.each([
		["disable", "disabled"],
		["quarantine", "quarantined"],
	] as const)("offers a version again after %s, once it was made ready", async (how, state) => {
		const hub = await open([gmail, newer]);
		const registry = await hub.session.plugins();
		await approve(hub, registry, gmail);
		await reserve(registry, newer);
		databaseOf(hub).write((scope) => registry[how](scope, gmail.id, 1));
		expect(rows(hub)).toMatchObject([
			{ version: "1.0.0", state, digests: { surface: null }, candidate: null },
		]);
		const { versionId } = await reserve(registry, gmail);
		expect(rows(hub)).toMatchObject([
			{ versionId, state, candidate: { versionId, version: "1.0.0" } },
		]);
		// With two versions waiting it offers the later one of the release.
		await reserve(registry, newer);
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", state, "1.0.1"]]);
		await approve(hub, registry, gmail);
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", "enabled", null]]);
	});

	it("is refused as a whole when one record doesn't hold", async () => {
		const hub = await open([gmail, slack]);
		const registry = await hub.session.plugins();
		await approve(hub, registry, gmail);
		await approve(hub, registry, slack);
		const before = rows(hub);
		expect(before.map(({ egress }) => [egress.hosts, egress.access])).toEqual([
			[
				["gmail.googleapis.com", "www.googleapis.com"],
				["read", "organize", "send"],
			],
			[["slack.com"], ["read", "send"]],
		]);
		const shift = (by: number) =>
			hub.session.store.write((sql) =>
				sql.run("UPDATE main.plugin_generations SET epoch=epoch+? WHERE plugin_id=?", [
					by,
					slack.id,
				]),
			);
		shift(1);
		expect(call(hub, hub.desktop.peer)).toEqual(refusal(503, "UNAVAILABLE"));
		shift(-1);
		expect(rows(hub)).toEqual(before);
	});

	it("is refused when an approval names other files than the registry holds", async () => {
		const hub = await open([gmail, slack]);
		const registry = await hub.session.plugins();
		await approve(hub, registry, gmail);
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", "enabled", null]]);
		await approve(hub, registry, slack, "a".repeat(64));
		expect(call(hub, hub.desktop.peer)).toEqual(refusal(503, "UNAVAILABLE"));
	});

	it("shows a plugin as turned off when the next release doesn't hold its version", async () => {
		const first = await open([gmail, slack]);
		const before = await first.session.plugins();
		for (const item of [gmail, slack]) await approve(first, before, item);
		const hub = await update(first, [newer, slack]);
		const registry = await hub.session.plugins();
		expect(rows(hub)).toMatchObject([
			{ version: "1.0.0", state: "staged", digests: { surface: null }, candidate: null },
			{ version: "1.0.0", state: "enabled", digests: { surface: SURFACE }, candidate: null },
		]);
		expect(rows(hub).map(({ restored }) => restored)).toEqual([false, false]);
		await reserve(registry, newer);
		expect(brief(hub)[0]).toEqual(["channel-gmail", "1.0.0", "staged", "1.0.1"]);
		await approve(hub, registry, newer);
		expect(brief(hub)[0]).toEqual(["channel-gmail", "1.0.1", "enabled", null]);
	});

	it("shows no plugin as enabled after a restore, until it is approved again", async () => {
		const hub = await open([gmail, slack]);
		const registry = await hub.session.plugins();
		const { id } = await approve(hub, registry, gmail);
		// The backup also has one that was only ready for review.
		const waiting = await reserve(registry, slack);
		const { devices, store } = hub.session;
		store.write((sql) => advanceEpochForRestore(devices, sql));
		expect(call(hub, hub.desktop.peer)).toEqual(refusal(403, "FORBIDDEN"));
		// An owner and a desktop of the new epoch: what was approved before belongs to the earlier one.
		store.write((sql) =>
			sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1"),
		);
		const next: Hub = { ...hub, desktop: await addDevice(hub, "desktop", 31) };
		expect(rows(next)).toMatchObject([
			{ id, state: "staged", restored: true, digests: { surface: null }, candidate: null },
			{
				id: waiting.registryId,
				state: "available",
				restored: false,
				candidate: { versionId: waiting.versionId },
			},
		]);
		await reserve(registry, gmail);
		expect(brief(next)[0]).toEqual(["channel-gmail", "1.0.0", "staged", "1.0.0"]);
		expect(rows(next)[0]?.restored).toBe(true);
		for (const item of [gmail, slack]) await approve(next, registry, item);
		expect(rows(next)).toMatchObject([
			{ id, state: "enabled", restored: false, candidate: null },
			{ id: waiting.registryId, state: "enabled", restored: false, candidate: null },
		]);
	});

	it("answers only a device that may administer the hub", async () => {
		const hub = await open([gmail]);
		const others = [
			await addDevice(hub, "mobile", 7),
			await addDevice(hub, "cli", 3),
			await addDevice(hub, "desktop", 15),
			await device(hub.transport),
		];
		const refused = () => {
			for (const { peer } of others) expect(call(hub, peer)).toEqual(refusal(403, "FORBIDDEN"));
		};
		// Nothing is told before the registry is open, which the desktop's request only starts.
		refused();
		expect(call(hub, hub.desktop.peer)).toEqual(refusal(503, "UNAVAILABLE"));
		const registry = await hub.session.plugins();
		await reserve(registry, gmail);
		refused();
		expect(brief(hub)).toEqual([["channel-gmail", "1.0.0", "available", "1.0.0"]]);
		await registry.close();
		refused();
		expect(call(hub, hub.desktop.peer)).toEqual(refusal(503, "UNAVAILABLE"));
	});

	it("takes no query and no body, and can only be read", async () => {
		const hub = await open([gmail]);
		await hub.session.plugins();
		const { peer } = hub.desktop;
		for (const query of ["?", `?afterId=${newId()}`, "?limit=1"])
			expect(call(hub, peer, "GET", `${PATH}${query}`)).toEqual(refusal(400, "INVALID_REQUEST"));
		for (const method of ["POST", "PUT", "DELETE", "HEAD"])
			expect(call(hub, peer, method)).toEqual(refusal(400, "INVALID_REQUEST"));
		expect(call(hub, peer, "GET", PATH, new Uint8Array())).toEqual(refusal(400, "INVALID_REQUEST"));
		for (const below of ["/", `/${newId()}`])
			expect(call(hub, peer, "GET", `${PATH}${below}`)).toEqual(refusal(404, "NOT_FOUND"));
	});

	it("fits all plugins with their longest names", async () => {
		const version = `1.0.0-${"a".repeat(122)}`;
		const ids = [
			"channel-gmail",
			"channel-slack",
			"ai-messages-api",
			"ai-responses-api",
			"ai-chat-completions",
		] as const;
		const largest = ids.map((id) => {
			const area = id.startsWith("channel-") ? undefined : "a".repeat(29);
			const classes = Array.from({ length: 16 }, (_, index) => `${area}${index + 10}`).flatMap(
				(name) => [`${name}.metadata`, `${name}.content`],
			);
			return bundle(id, {
				version,
				manifest: { ...manifest(id, version), ...(area ? { dataClasses: classes } : {}) },
			});
		});
		const hub = await open(largest);
		const registry = await hub.session.plugins();
		for (const item of largest) await reserve(registry, item);
		expect(rows(hub).map(({ pluginId }) => pluginId)).toEqual(ids);
		const { status, body } = hub.api.dispatch(hub.desktop.peer, "GET", PATH, undefined);
		expect(body.byteLength).toBeGreaterThan(3 * 32 * 40);
		expect(
			nativeHttpResponseBytes({ method: "GET", path: PATH, body: undefined }, { status, body }),
		).toHaveLength(body.byteLength);
	});
});

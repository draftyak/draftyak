// @vitest-environment node
import type { components } from "@draftyak/client";
import {
	DeviceStatus,
	EventFrame,
	EventsRequest,
	OperationRequest,
} from "@draftyak/protocol/device-api";
import {
	CONFIRMATION_PRESETS,
	DeviceCapability,
	PublicKeySpki,
} from "@draftyak/protocol/entities/device";
import { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import type * as z from "zod";
import {
	AuditPage,
	BUILT_IN_PLUGIN_IDS,
	type BuiltInPluginId,
	DESKTOP_CAPABILITIES,
	DesktopReviewRequest,
	DevicePage,
	DeviceStatusReply,
	EventCursor,
	EventFrameReply,
	PluginList,
	type PluginRecord,
	SchedulingReply,
} from "../../src/desktop/desktop-records.ts";
import { publishAiModes } from "../../src/features/ai-mode-store.ts";
import { addAiMode } from "../../src/features/ai-modes.ts";
import {
	auditEvent,
	auditPage,
	device,
	devicePage,
	digest,
	id,
	plugin,
	pluginList,
	scheduling,
	status,
} from "./desktop-fixtures.ts";

type Published = components["schemas"];
type Fixed<Value> = { readonly [Key in keyof Value]: Fixed<Value[Key]> };
/** The hub lists its own plugins; the app also reads one that came with its optional module. */
type HubPlugins = {
	readonly plugins: readonly (Omit<PluginRecord, "pluginId"> & {
		readonly pluginId: BuiltInPluginId;
	})[];
};

function agree(local: z.ZodType, contract: z.ZodType, values: readonly unknown[]): void {
	for (const value of values) {
		const ours = local.safeParse(value);
		const theirs = contract.safeParse(value);
		expect([value, ours.success]).toEqual([value, theirs.success]);
		expect(ours.data).toEqual(theirs.data);
	}
}

describe("browser copies of the device API contracts", () => {
	it("holds the capabilities in canonical order, as an approving desktop does", () => {
		expect(DESKTOP_CAPABILITIES).toEqual(DeviceCapability.options);
		expect(DESKTOP_CAPABILITIES).toEqual(CONFIRMATION_PRESETS.desktop);
	});

	it("reads device status as the contract does", () => {
		agree(DeviceStatusReply, DeviceStatus, [
			status,
			{ ...status, confirmed: false, capabilities: [] },
			{ ...status, testUpstreams: true, capabilities: ["read"] },
			{ ...status, confirmed: false },
			{ ...status, capabilities: [] },
			{ ...status, capabilities: ["draft", "read"] },
			{ ...status, capabilities: ["read", "read"] },
			{ ...status, capabilities: ["host:sms"] },
			{ ...status, epoch: -1 },
			{ ...status, epoch: 1.5 },
			{ ...status, deviceId: "dytest" },
			{ ...status, testUpstreams: undefined },
			{ ...status, url: "https://dytest.example.invalid" },
			null,
			[],
		]);
	});

	it("reads scheduling status as the contract does", () => {
		agree(SchedulingReply, SchedulingStatus, [
			scheduling,
			{ mode: "service", scheduler: "unavailable", syncPaused: true },
			{ ...scheduling, mode: "dytest" },
			{ ...scheduling, scheduler: "stopped" },
			{ ...scheduling, syncPaused: 1 },
			{ ...scheduling, extra: true },
			{ mode: "sidecar" },
			undefined,
		]);
	});

	it("reads event frames and cursors as the contract does", () => {
		const event = { type: "event", cursor: "7", kind: "devices.changed", ids: [id(2)] };
		agree(EventFrameReply, EventFrame, [
			{ type: "ready", cursor: "" },
			{ type: "ready", cursor: "c".repeat(512) },
			{ type: "ready", cursor: "c".repeat(513) },
			{ type: "ready", cursor: "\u00e9" },
			{ type: "ready" },
			event,
			{ ...event, ids: [] },
			{ ...event, ids: [id(2), id(2)] },
			{ ...event, ids: Array.from({ length: 101 }, (_, index) => id(index)) },
			{ ...event, kind: "Devices" },
			{ ...event, kind: "devices.changed\n" },
			{ ...event, kind: "k".repeat(65) },
			{ ...event, body: "DYTEST-content" },
			{ type: "reset", reason: "epoch_changed" },
			{ type: "reset", reason: "dytest" },
			{ type: "close" },
		]);
		for (const after of [null, "", "7", "c".repeat(513), "\u00e9", 7, undefined])
			expect(EventCursor.safeParse(after).success).toBe(EventsRequest.safeParse({ after }).success);
	});

	it("asks only for reviews the device API can create", () => {
		const reviews = [
			{ kind: "pair-confirm", ids: [id(2)], preset: "desktop" },
			{ kind: "plugin.install", ids: [id(40), id(41)] },
			{ kind: "plugin.upgrade", ids: [id(40), id(42)] },
			{ kind: "ai.credential-connect", ids: [id(11)] },
			{ kind: "ai.credential-disconnect", ids: [id(11)] },
			{ kind: "tool.secret-set", ids: [id(11)] },
			{ kind: "policy.routing-loosen", ids: [id(1), id(11)] },
		];
		for (const review of reviews) {
			expect(DesktopReviewRequest.safeParse(review).data).toEqual(review);
			expect(OperationRequest.safeParse(review).success).toBe(true);
		}
		for (const refused of [
			{ kind: "pair-confirm", ids: [id(2)] },
			{ kind: "pair-confirm", ids: [id(2)], preset: "mobile" },
			{ kind: "pair-confirm", ids: [id(2), id(3)], preset: "desktop" },
			{ kind: "plugin.install", ids: [id(40)] },
			{ kind: "plugin.install", ids: [id(40), id(40)] },
			{ kind: "plugin.upgrade", ids: [id(40), id(41)], statement: "DYTEST-statement" },
			{ kind: "plugin.install", ids: ["https://dytest.example.invalid", id(41)] },
			{ kind: "ai.credential-connect", ids: [id(11), id(12)] },
			{ kind: "ai.credential-connect", ids: [id(11)], preset: "desktop" },
			{ kind: "ai.credential-disconnect", ids: ["DYTEST-instance"] },
			{ kind: "tool.secret-set", ids: [id(11)], secret: "DYTEST-secret" },
			{ kind: "policy.routing-loosen", ids: [id(11)] },
			{ kind: "policy.routing-loosen", ids: [id(11), id(11)] },
			{ kind: "security.key-rotate", ids: [] },
			{ kind: "approval.send.v1", ids: [id(2)] },
		])
			expect(DesktopReviewRequest.safeParse(refused).success).toBe(false);
	});
});

it("types the lists as the hub's API description does", () => {
	expectTypeOf<Fixed<DevicePage>>().toEqualTypeOf<Fixed<Published["draftyak.native.DevicePage"]>>();
	expectTypeOf<Fixed<HubPlugins>>().toEqualTypeOf<Fixed<Published["draftyak.native.PluginList"]>>();
	expectTypeOf<HubPlugins>().toExtend<PluginList>();
	expectTypeOf<Fixed<AuditPage>>().toEqualTypeOf<Fixed<Published["draftyak.native.AuditPage"]>>();
});

describe("device pages", () => {
	const accepts = (value: unknown): boolean => DevicePage.safeParse(value).success;

	it("accepts confirmed, pending, older-epoch, revoked and test-key devices", () => {
		const page = devicePage([
			device(1),
			device(2, { capabilities: [], confirmedEpoch: null, keyClass: null }),
			device(3, { capabilities: [], confirmedEpoch: 3 }),
			device(4, { capabilities: [], revoked: true }),
			device(5, { capabilities: [], keyClass: "dev" }),
		]);
		expect(DevicePage.parse(page)).toEqual(page);
		expect(PublicKeySpki.safeParse(device(1).approvalKey).success).toBe(true);
	});

	it.each([
		["capabilities without confirmation", { confirmedEpoch: null }],
		["capabilities from an older epoch", { confirmedEpoch: 3 }],
		["capabilities on a revoked device", { revoked: true }],
		["capabilities with test keys", { keyClass: "dev" }],
		["a confirmed device that may do nothing", { capabilities: [] }],
		["a future confirmation", { confirmedEpoch: 5, capabilities: [] }],
		["a name over 64 characters", { name: "n".repeat(65) }],
		["an empty name", { name: "" }],
		["a short key hash", { spkiSha256: digest(1).slice(1) }],
		["a key that is not P-256", { approvalKey: "A".repeat(122) }],
		["an unknown key class", { keyClass: "volatile" }],
	])("refuses %s", (_name, changes) => {
		expect(accepts({ ...devicePage([]), devices: [{ ...device(2), ...changes }] })).toBe(false);
	});

	it("refuses repeated rows, secret fields, large pages and positions it did not show", () => {
		expect(accepts(devicePage([device(1), device(1)]))).toBe(false);
		expect(accepts(devicePage([device(1), device(2)], id(2)))).toBe(true);
		expect(accepts(devicePage([device(1), device(2)], id(1)))).toBe(false);
		expect(accepts(devicePage([], id(1)))).toBe(false);
		expect(accepts({ ...devicePage([]), devices: [{ ...device(1), pin: "000000" }] })).toBe(false);
		const rows = Array.from({ length: 51 }, (_, index) => device(index));
		expect(accepts(devicePage(rows.slice(0, 50)))).toBe(true);
		expect(accepts(devicePage(rows))).toBe(false);
	});
});

describe("plugin lists", () => {
	const accepts = (value: unknown): boolean => PluginList.safeParse(value).success;
	const added = plugin({
		id: id(54),
		pluginId: "dytest-ai",
		kind: "ai-provider",
		dataClasses: ["gmail.content"],
		egress: { profile: "responses-plan-v1", hosts: [], access: [] },
	});
	const other = { ...added, id: id(55), pluginId: "dytest-other-ai" };
	afterEach(() => publishAiModes({ added: [], module: "none" }));

	it("accepts the five built-in plugins, each once", () => {
		const provider = {
			kind: "ai-provider" as const,
			dataClasses: ["gmail.content"],
			egress: { profile: "messages-api-v1" as const, hosts: [], access: [] },
		};
		const list = pluginList(
			plugin(),
			plugin({
				id: id(50),
				pluginId: "channel-slack",
				dataClasses: ["slack.content"],
				egress: { profile: "slack-v1", hosts: ["slack.example.test"], access: ["read", "send"] },
			}),
			plugin({ ...provider, id: id(51), pluginId: "ai-messages-api" }),
			plugin({
				...provider,
				id: id(52),
				pluginId: "ai-responses-api",
				egress: { ...provider.egress, profile: "responses-api-v1" },
			}),
			plugin({
				...provider,
				id: id(53),
				pluginId: "ai-chat-completions",
				egress: { ...provider.egress, profile: "chat-completions-v1", hosts: ["::1"] },
			}),
		);
		expect(PluginList.parse(list)).toEqual(list);
		expect(list.plugins.map(({ pluginId }) => pluginId)).toEqual(BUILT_IN_PLUGIN_IDS);
		expect(accepts(pluginList(plugin(), plugin({ id: id(60) })))).toBe(false);
		expect(accepts(pluginList(plugin(), plugin({ pluginId: "channel-slack" })))).toBe(false);
	});

	it("accepts a plugin that came with a billing mode while the mode is there", () => {
		publishAiModes({ module: "loaded" });
		const slot = { mode: "dytest-mode", component: () => null };
		const entry = (id: string) => ({
			provider: slot,
			billing: { ...slot, label: "DYTEST" },
			plugin: { id, label: "DYTEST plan", profiles: ["responses-plan-v1"] as const },
		});
		const release = addAiMode(entry("dytest-ai"));
		expect(accepts(pluginList(added))).toBe(true);
		const wrong = { ...added.egress, profile: "responses-api-v1" as const };
		expect(accepts(pluginList({ ...added, egress: wrong }))).toBe(false);
		release();
		expect(accepts(pluginList(added))).toBe(false);
		const forged = addAiMode(entry("ai-messages-api"));
		expect(accepts(pluginList({ ...added, pluginId: "ai-messages-api" }))).toBe(false);
		forged();
	});

	it.each(["none", "loading", "failed"] as const)(
		"leaves an unknown provider out while the app's optional module is %s",
		(module) => {
			publishAiModes({ module });
			expect(PluginList.parse(pluginList(added, plugin(), other))).toEqual(pluginList(plugin()));
			expect(PluginList.parse(pluginList(added))).toEqual(pluginList());
			publishAiModes({ module: "loaded" });
			expect(accepts(pluginList(added, plugin()))).toBe(false);
			expect(accepts(pluginList(plugin()))).toBe(true);
		},
	);

	it.each([
		["the kind and profile of a channel", { kind: "channel", egress: plugin().egress }],
		["the profile of a channel", { egress: plugin().egress }],
		["another trust level", { trust: "community" }],
		["an id no plugin can have", { pluginId: "<b>dytest</b>" }],
		["no plugin id", { pluginId: "" }],
		["a missing hash", { digests: { ...added.digests, manifest: null } }],
		["a new version without its candidate", { state: "available" }],
		["a changed version under one id", { candidate: { versionId: id(41), version: "1.2.4" } }],
		["a secret", { token: "DYTEST-token" }],
		["the plugin id of the app's own channel", { pluginId: "channel-slack" }],
		["the plugin id of the app's own provider", { pluginId: "ai-messages-api" }],
		["the row id of a known plugin", { id: plugin().id }],
		["the row id of another unknown one", { id: other.id }],
		["the plugin id of another unknown one", { pluginId: other.pluginId }],
	])("refuses the list if an unknown provider's row has %s", (_name, changes) => {
		publishAiModes({ module: "failed" });
		expect(accepts(pluginList(plugin(), added, other))).toBe(true);
		expect(accepts({ plugins: [plugin(), { ...added, ...changes }, other] })).toBe(false);
	});

	it.each([
		["a plugin the app does not ship", { pluginId: "channel-hello" }],
		["another trust level", { trust: "community" }],
		["another runtime", { runtime: "python" }],
		["another isolation level", { isolation: "none" }],
		["the wrong kind", { kind: "ai-provider" }],
		["another plugin's egress profile", { egress: { ...plugin().egress, profile: "slack-v1" } }],
		["a full URL as a host", { egress: { ...plugin().egress, hosts: ["https://a.test/x"] } }],
		["access out of order", { egress: { ...plugin().egress, access: ["send", "read"] } }],
		["a version with markup", { version: "<b>1</b>" }],
		["a missing hash", { digests: { ...plugin().digests, manifest: null } }],
		["a data class it cannot hold", { dataClasses: ["dytest"] }],
		["an unexplained new plugin", { state: "available" }],
		["an upgrade to its own version", { candidate: { versionId: id(42), version: "1.2.3" } }],
		["a changed version under one id", { candidate: { versionId: id(41), version: "1.2.4" } }],
		["a secret", { token: "DYTEST-token" }],
	])("refuses %s", (_name, changes) => {
		expect(accepts({ plugins: [{ ...plugin(), ...changes }] })).toBe(false);
	});

	it("accepts a version that waits for review", () => {
		const candidate = { versionId: id(41), version: "1.2.3" };
		expect(accepts(pluginList(plugin({ state: "available", candidate })))).toBe(true);
		expect(accepts(pluginList(plugin({ state: "disabled", candidate })))).toBe(true);
		expect(
			accepts(pluginList(plugin({ candidate: { versionId: id(42), version: "1.3.0" } }))),
		).toBe(true);
	});
});

describe("audit pages", () => {
	const accepts = (value: unknown): boolean => AuditPage.safeParse(value).success;

	it("accepts ids and refuses content, repeats and unbounded rows", () => {
		const hub = auditEvent(3, { actor: { kind: "hub", id: null }, refs: {} });
		expect(AuditPage.parse(auditPage([auditEvent(4), hub], id(3)))).toEqual(
			auditPage([auditEvent(4), hub], id(3)),
		);
		expect(accepts(auditPage([auditEvent(4), auditEvent(4)]))).toBe(false);
		expect(accepts(auditPage([auditEvent(4), hub], id(4)))).toBe(false);
		expect(accepts(auditPage([{ ...auditEvent(4), refs: { subject: "DYTEST-subject" } }]))).toBe(
			false,
		);
		expect(accepts({ events: [{ ...auditEvent(4), note: "DYTEST" }], nextId: null })).toBe(false);
		const refs = Object.fromEntries(Array.from({ length: 33 }, (_, at) => [`r${at}`, id(at)]));
		expect(accepts(auditPage([auditEvent(4, { refs })]))).toBe(false);
		expect(accepts(auditPage(Array.from({ length: 51 }, (_, index) => auditEvent(index))))).toBe(
			false,
		);
	});
});

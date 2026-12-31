import { DataClass } from "@draftyak/protocol/data-class";
import type { DeviceStatus, EventFrame } from "@draftyak/protocol/device-api";
import { AuditEvent } from "@draftyak/protocol/entities/audit";
import type { DeviceCapability, KeyClass } from "@draftyak/protocol/entities/device";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type { AiProfile, ChannelProfile } from "@draftyak/protocol/manifest";
import { AI_HTTP_PROFILES } from "@draftyak/protocol/manifest/ai-http";
import { boundedText, Sha256Hex, Ulid, UtcMs } from "@draftyak/protocol/scalars";
import * as z from "zod";
import { addedPlugins, aiModes } from "../features/ai-mode-store.ts";
import type { DesktopReview, KnownPage } from "./desktop-bridge.ts";

// The device API's own schemas need Node, so these are its browser copies; a test compares them.

/** Canonical order, and everything an approving desktop holds. */
export const DESKTOP_CAPABILITIES: readonly DeviceCapability[] = Object.freeze([
	"read",
	"draft",
	"organize",
	"approve",
	"admin",
]);
const held = z
	.array(z.enum(DESKTOP_CAPABILITIES))
	.max(DESKTOP_CAPABILITIES.length)
	.refine((items) => ordered(items, DESKTOP_CAPABILITIES));
const count = z.int().min(0);

function ordered<Item>(items: readonly Item[], order: readonly Item[]): boolean {
	return items.every(
		(item, index) => index === 0 || order.indexOf(items[index - 1] as Item) < order.indexOf(item),
	);
}
function distinct(items: readonly unknown[]): boolean {
	return new Set(items).size === items.length;
}
/** The next position is the last id shown, so a page can neither repeat nor skip. */
function continues(rows: readonly { readonly id: string }[], nextId: string | null): boolean {
	return distinct(rows.map(({ id }) => id)) && (nextId === null || nextId === rows.at(-1)?.id);
}

export const DeviceStatusReply: z.ZodType<DeviceStatus> = z
	.strictObject({
		deviceId: Ulid,
		epoch: count,
		confirmed: z.boolean(),
		capabilities: held,
		testUpstreams: z.boolean(),
	})
	.refine(({ confirmed, capabilities }) => confirmed === capabilities.length > 0);

export const SchedulingReply: z.ZodType<SchedulingStatus> = z.strictObject({
	mode: z.enum(["sidecar", "service"]),
	scheduler: z.enum(["running", "unavailable"]),
	syncPaused: z.boolean(),
});

const cursor = z
	.string()
	.max(512)
	.refine((text) => [...text].every((char) => char.charCodeAt(0) < 128));
export const EventCursor: z.ZodType<string | null> = cursor.nullable();
/** A draft's revision as a query names it, or 0 for the place before the first one. */
export const RevisionNumber: z.ZodType<string> = z.string().regex(/^(?:0|[1-9][0-9]{0,14})$/);
export const EventFrameReply: z.ZodType<EventFrame> = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("ready"), cursor }),
	z.strictObject({
		type: z.literal("event"),
		cursor,
		kind: z
			.string()
			.max(64)
			.regex(/^[a-z][a-z0-9.-]*$/),
		ids: z.array(Ulid).max(100).refine(distinct),
	}),
	z.strictObject({
		type: z.literal("reset"),
		reason: z.enum(["cursor_expired", "epoch_changed", "resync_required"]),
	}),
]);

/** A paired device. capabilities is what it may do now, so it is empty until confirmed. */
export interface DeviceRecord {
	readonly id: string;
	readonly name: string;
	readonly keyClass: KeyClass | null;
	readonly capabilities: readonly DeviceCapability[];
	readonly confirmedEpoch: number | null;
	readonly revoked: boolean;
	readonly pairedAt: number;
	/** The SHA-256 its transport certificate's key is pinned by. */
	readonly spkiSha256: string;
	/** The public key that verifies its approvals. */
	readonly approvalKey: string;
}
export interface DevicePage {
	readonly epoch: number;
	readonly devices: readonly DeviceRecord[];
	readonly nextId: string | null;
}
export const DevicePage: z.ZodType<DevicePage> = z
	.strictObject({
		epoch: count,
		devices: z
			.array(
				z.strictObject({
					id: Ulid,
					name: boundedText(64).min(1),
					keyClass: z.enum(["keyring", "dev"]).nullable(),
					capabilities: held,
					confirmedEpoch: count.nullable(),
					revoked: z.boolean(),
					pairedAt: UtcMs,
					spkiSha256: Sha256Hex,
					approvalKey: z
						.string()
						.length(122)
						.regex(/^MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE[A-Za-z0-9_-]{85}[AQgw]$/),
				}),
			)
			.max(50),
		nextId: Ulid.nullable(),
	})
	.refine(
		({ epoch, devices, nextId }) =>
			continues(devices, nextId) &&
			devices.every(
				({ capabilities, confirmedEpoch, keyClass, revoked }) =>
					(confirmedEpoch ?? 0) <= epoch &&
					capabilities.length > 0 === (!revoked && keyClass !== "dev" && confirmedEpoch === epoch),
			),
	);

export type BuiltInPluginId =
	| "channel-gmail"
	| "channel-slack"
	| "ai-messages-api"
	| "ai-responses-api"
	| "ai-chat-completions";
interface BuiltInPlugin {
	readonly label: string;
	readonly kind: "channel" | "ai-provider";
	readonly profiles: readonly (ChannelProfile | AiProfile)[];
}
/** The app's own plugins, which it always ships. */
export const BUILT_IN_PLUGINS: Readonly<Record<BuiltInPluginId, BuiltInPlugin>> = Object.freeze({
	"channel-gmail": {
		label: "Gmail",
		kind: "channel",
		profiles: ["gmail-v1", "gmail-readonly-v1"],
	},
	"channel-slack": { label: "Slack", kind: "channel", profiles: ["slack-v1"] },
	"ai-messages-api": {
		label: "Messages API",
		kind: "ai-provider",
		profiles: ["messages-api-v1"],
	},
	"ai-responses-api": {
		label: "Responses API",
		kind: "ai-provider",
		profiles: ["responses-api-v1"],
	},
	"ai-chat-completions": {
		label: "Chat Completions API",
		kind: "ai-provider",
		profiles: ["chat-completions-v1"],
	},
});
export const BUILT_IN_PLUGIN_IDS: readonly BuiltInPluginId[] = Object.freeze(
	Object.keys(BUILT_IN_PLUGINS) as BuiltInPluginId[],
);
interface ShippedPlugin extends BuiltInPlugin {
	readonly id: string;
}
/** The only plugins this app ships: its own, then the ones that came with a billing mode. */
export function shippedPlugins(): readonly ShippedPlugin[] {
	const own = BUILT_IN_PLUGIN_IDS.map((id) => ({ id, ...BUILT_IN_PLUGINS[id] }));
	const added = addedPlugins().filter(({ id }) => !Object.hasOwn(BUILT_IN_PLUGINS, id));
	return [
		...own,
		...added.map(
			({ id, label, profiles }) => ({ id, label, kind: "ai-provider", profiles }) as const,
		),
	];
}

export type EgressAccess = "read" | "organize" | "send";
/** "available": shipped with the app and verified, but never installed. */
export type PluginState = "available" | "staged" | "enabled" | "disabled" | "quarantined";
export interface PluginRecord {
	readonly id: string;
	readonly pluginId: string;
	readonly kind: "channel" | "ai-provider";
	readonly versionId: string;
	readonly version: string;
	readonly state: PluginState;
	readonly trust: "first-party";
	readonly runtime: "node";
	readonly isolation: "standard";
	readonly dataClasses: readonly string[];
	readonly egress: {
		readonly profile: ChannelProfile | AiProfile;
		/** Empty when the destination comes from a provider connection. */
		readonly hosts: readonly string[];
		readonly access: readonly EgressAccess[];
	};
	readonly digests: {
		/** The npm package's SHA-512 integrity; the others are SHA-256. */
		readonly package: string;
		readonly manifest: string;
		readonly egress: string;
		readonly send: string | null;
		readonly surface: string | null;
	};
	/** A verified version that waits for the owner's review. */
	readonly candidate: { readonly versionId: string; readonly version: string } | null;
}
export interface PluginList {
	readonly plugins: readonly PluginRecord[];
}
const version = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[0-9A-Za-z.+-]+$/);
const accesses: readonly EgressAccess[] = ["read", "organize", "send"];
const plugin: z.ZodType<PluginRecord> = z
	.strictObject({
		id: Ulid,
		pluginId: z
			.string()
			.max(64)
			.regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/),
		kind: z.enum(["channel", "ai-provider"]),
		versionId: Ulid,
		version,
		state: z.enum(["available", "staged", "enabled", "disabled", "quarantined"]),
		trust: z.literal("first-party"),
		runtime: z.literal("node"),
		isolation: z.literal("standard"),
		dataClasses: z.array(DataClass).min(1).max(32).refine(distinct),
		egress: z.strictObject({
			profile: z.enum([
				...Object.values(BUILT_IN_PLUGINS).flatMap(({ profiles }) => profiles),
				...AI_HTTP_PROFILES,
			]),
			hosts: z
				.array(
					z
						.string()
						.min(1)
						.max(253)
						.regex(/^[a-z0-9.:-]+$/),
				)
				.max(16)
				.refine(distinct),
			access: z
				.array(z.enum(accesses))
				.max(accesses.length)
				.refine((items) => ordered(items, accesses)),
		}),
		digests: z.strictObject({
			package: z
				.string()
				.length(95)
				.regex(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/),
			manifest: Sha256Hex,
			egress: Sha256Hex,
			send: Sha256Hex.nullable(),
			surface: Sha256Hex.nullable(),
		}),
		candidate: z.strictObject({ versionId: Ulid, version }).nullable(),
	})
	.refine(
		({ kind, versionId, version, state, egress, candidate }) =>
			(kind === "ai-provider") === AI_HTTP_PROFILES.some((profile) => profile === egress.profile) &&
			(state !== "available" || candidate?.versionId === versionId) &&
			(candidate === null ||
				(candidate.versionId === versionId) === (candidate.version === version)),
	);

function shipped({ pluginId, kind, egress }: PluginRecord): boolean {
	const known = shippedPlugins().find(({ id }) => id === pluginId);
	return kind === known?.kind && known.profiles.includes(egress.profile);
}
function leftOut({ pluginId, kind }: PluginRecord): boolean {
	return (
		kind === "ai-provider" &&
		aiModes.getSnapshot().module !== "loaded" &&
		!shippedPlugins().some(({ id }) => id === pluginId)
	);
}
/**
 * A record for a plugin that the app doesn't ship refuses the list. Only an unknown provider is left
 * out instead until the app's optional module, which may bring it, has loaded.
 */
export const PluginList: z.ZodType<PluginList> = z.strictObject({
	plugins: z
		.array(plugin)
		.max(64)
		.refine(
			(rows) =>
				distinct(rows.map(({ id }) => id)) && distinct(rows.map(({ pluginId }) => pluginId)),
		)
		.transform((rows) => rows.filter((row) => !leftOut(row)))
		.refine((rows) => rows.every(shipped)),
});

/** Newest first; nextId asks for the events before it. */
export interface AuditPage {
	readonly events: readonly AuditEvent[];
	readonly nextId: string | null;
}
export const AuditPage: z.ZodType<AuditPage> = z
	.strictObject({
		events: z.array(AuditEvent.refine(({ refs }) => Object.keys(refs).length <= 32)).max(50),
		nextId: Ulid.nullable(),
	})
	.refine(({ events, nextId }) => continues(events, nextId));

export const DesktopReviewRequest: z.ZodType<DesktopReview> = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("pair-confirm"),
		ids: z.tuple([Ulid]),
		preset: z.literal("desktop"),
	}),
	z.strictObject({
		kind: z.enum(["plugin.install", "plugin.upgrade", "policy.routing-loosen"]),
		ids: z.tuple([Ulid, Ulid]).refine(distinct),
	}),
	z.strictObject({
		kind: z.enum(["ai.credential-connect", "ai.credential-disconnect", "tool.secret-set"]),
		ids: z.tuple([Ulid]),
	}),
]);

/** A page outside this list can't be asked for, and an address never can. */
export const KnownPageRequest: z.ZodType<KnownPage> = z.enum(["manage-usage"]);

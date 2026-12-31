import { isIP } from "node:net";
import { ModelId } from "@draftyak/protocol/ai-provider-v1";
import { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type Json, manifestJson } from "@draftyak/protocol/manifest/json";
import { fields } from "../../jobs/values.ts";
import {
	type AiProfileDestination,
	type AiProviderSettings,
	compatibleEndpointPath,
} from "../../plugins/broker/ai/index.ts";
import {
	addressFacts,
	captureEgressPolicy,
	type EgressPolicy,
	egressHost,
	egressPort,
} from "../../plugins/broker/network/index.ts";
import { deepFreeze } from "../../plugins/supervisor/generation.ts";

export const MAX_AI_ENDPOINT_BYTES = 2_048;
export const MAX_AI_SETTINGS_BYTES = 4_096;

export type AiInstanceFormat = Extract<
	AiProviderSettings,
	{ readonly kind: "compatible" }
>["format"];
export interface AiInstanceSettings {
	readonly [name: string]: Json;
}
/** Everything about an instance that its owner can change. A change makes a new revision. */
export interface AiInstanceConfiguration {
	/** The address drafts are sent to, path included: a hosted profile's own, else the owner's. */
	readonly endpoint: string;
	/** A compatible server's wire format; null for a hosted profile. */
	readonly format: AiInstanceFormat | null;
	/** Null until the owner has picked one, such as before a first sign-in. */
	readonly model: string | null;
	readonly settings: AiInstanceSettings;
	/** What the owner declared about the provider: whether it may train on what it gets. */
	readonly training: TrainingPosture;
	/** The owner accepted that drafts cross the local network unencrypted. True only where they do. */
	readonly allowPlaintextLan: boolean;
}

export type AiInstanceErrorCode =
	| "AI_INSTANCE_INVALID"
	| "AI_INSTANCE_PROFILE_REFUSED"
	| "AI_INSTANCE_ENDPOINT_REFUSED"
	| "AI_INSTANCE_PLAINTEXT_LAN"
	| "AI_INSTANCE_LIMIT"
	| "AI_INSTANCE_NOT_FOUND"
	| "AI_INSTANCE_STALE"
	| "AI_INSTANCE_DISABLED"
	| "AI_INSTANCE_MODEL_MISSING"
	| "AI_INSTANCE_CREDENTIAL_MISSING"
	| "AI_INSTANCE_UNAVAILABLE";
/** Fixed and content-free: no address, name or setting goes with it. */
export class AiInstanceError extends Error {
	readonly code: AiInstanceErrorCode;
	constructor(code: AiInstanceErrorCode) {
		super("AI instance operation refused");
		this.name = "AiInstanceError";
		this.code = code;
	}
}
export function refuse(code: AiInstanceErrorCode): never {
	throw new AiInstanceError(code);
}
/** Any other error becomes `code`; what it said can hold an address or a setting. */
export function guard<T>(code: AiInstanceErrorCode, work: () => T): T {
	try {
		return work();
	} catch (error) {
		throw error instanceof AiInstanceError ? error : new AiInstanceError(code);
	}
}

const FORMATS: readonly unknown[] = ["json_schema", "json_object", "ollama"];
// The instance's own fields. A setting of the same name could pass for one of them.
const RESERVED = ["endpoint", "format", "model", "training", "allowPlaintextLan"];
const LOCAL_NETWORK = ["private", "carrier-grade-nat", "link-local"];
/**
 * Where a provider may be at all: when one is saved, when it is allowed for an account and when it
 * gets a request. Only a server that the owner named may be here or in the local network.
 */
export const PROVIDER_NETWORK: EgressPolicy = captureEgressPolicy({
	deniedAddresses: [],
	deniedPorts: [],
	allowLocal: true,
});

function endpointUrl(value: unknown): URL {
	return guard("AI_INSTANCE_ENDPOINT_REFUSED", () => {
		if (typeof value !== "string" || value.length > MAX_AI_ENDPOINT_BYTES || /[?#]/.test(value))
			return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
		const url = new URL(value);
		// The parser's own spelling is ASCII, so the length above counts bytes.
		if (
			url.href !== value ||
			(url.protocol !== "https:" && url.protocol !== "http:") ||
			url.username !== "" ||
			url.password !== ""
		)
			return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
		return url;
	});
}
function settingsText(value: unknown): string {
	// manifestJson reads text and bytes as JSON; only an object is a group of settings.
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		ArrayBuffer.isView(value)
	)
		return refuse("AI_INSTANCE_INVALID");
	const copy = manifestJson(value) as AiInstanceSettings;
	const text = canonicalize(copy);
	if (
		RESERVED.some((name) => Object.hasOwn(copy, name)) ||
		Buffer.byteLength(text) > MAX_AI_SETTINGS_BYTES
	)
		return refuse("AI_INSTANCE_INVALID");
	return text;
}

/** An instance's configuration as its row holds it: settings as canonical JSON. */
export interface StoredConfiguration {
	readonly endpoint: string;
	readonly allow_plaintext_lan: 0 | 1;
	readonly format: AiInstanceFormat | null;
	readonly model: string | null;
	readonly settings: string;
	readonly training: TrainingPosture;
}
function stored(raw: unknown): StoredConfiguration {
	return guard("AI_INSTANCE_INVALID", () => {
		const value = fields(raw, [
			"endpoint",
			"format",
			"model",
			"settings",
			"training",
			"allowPlaintextLan",
		]);
		if (
			typeof value.allowPlaintextLan !== "boolean" ||
			!TrainingPosture.safeParse(value.training).success ||
			(value.format !== null && !FORMATS.includes(value.format)) ||
			(value.model !== null && !ModelId.safeParse(value.model).success)
		)
			return refuse("AI_INSTANCE_INVALID");
		return Object.freeze({
			endpoint: endpointUrl(value.endpoint).href,
			allow_plaintext_lan: value.allowPlaintextLan ? 1 : 0,
			format: value.format as AiInstanceFormat | null,
			model: value.model as string | null,
			settings: settingsText(value.settings),
			training: value.training as TrainingPosture,
		});
	});
}

const hostOf = ({ hostname }: URL): string =>
	hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
export type AiInstanceDestination = "local" | "local-network" | "cloud";
/** Where an address leads as far as it says so itself: null for a name, undefined for nowhere. */
function place(host: string): AiInstanceDestination | null | undefined {
	if (host === "localhost") return "local";
	if (isIP(host) === 0) return null;
	const { family, locality } = addressFacts(host);
	// The broker opens no IPv4 address that is wrapped in an IPv6 one.
	if (family !== isIP(host)) return undefined;
	if (locality === "loopback") return "local";
	if (locality === "public") return "cloud";
	return LOCAL_NETWORK.includes(locality) ? "local-network" : undefined;
}
/** Whether drafts leave this computer unencrypted. An address the broker never opens is refused. */
function crossesInPlainText(url: URL): boolean {
	return guard("AI_INSTANCE_ENDPOINT_REFUSED", () => {
		const host = hostOf(url);
		egressHost(host, true);
		egressPort(Number(url.port || (url.protocol === "https:" ? 443 : 80)), PROVIDER_NETWORK);
		const destination = place(host);
		if (destination === undefined) return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
		if (url.protocol === "https:") return false;
		if (destination === "cloud") return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
		// The broker looks a name up again before each request and refuses a public answer.
		return destination !== "local";
	});
}
/**
 * Where an instance's drafts go: a hosted profile's to the cloud, and to an owner's server by its
 * address. Null for a name, which only a lookup can place. For display; it permits nothing.
 */
export function aiInstanceDestination({
	endpoint,
	format,
}: Pick<AiInstanceConfiguration, "endpoint" | "format">): AiInstanceDestination | null {
	return format === null ? "cloud" : (place(hostOf(new URL(endpoint))) ?? null);
}

/** The owner's configuration for a profile, or a refusal. `destination` is the registry's answer. */
export function admitConfiguration(
	destination: AiProfileDestination | undefined,
	raw: unknown,
): StoredConfiguration {
	const value = stored(raw);
	if (!destination) return refuse("AI_INSTANCE_PROFILE_REFUSED");
	if (destination.kind === "fixed") {
		if (value.format !== null || value.allow_plaintext_lan !== 0)
			return refuse("AI_INSTANCE_INVALID");
		if (value.endpoint !== destination.endpoint) return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
		return value;
	}
	if (value.format === null) return refuse("AI_INSTANCE_INVALID");
	const url = endpointUrl(value.endpoint);
	if (value.endpoint !== `${url.origin}${compatibleEndpointPath(value.format)}`)
		return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
	if (crossesInPlainText(url) !== (value.allow_plaintext_lan === 1))
		return refuse(
			value.allow_plaintext_lan === 1 ? "AI_INSTANCE_INVALID" : "AI_INSTANCE_PLAINTEXT_LAN",
		);
	return value;
}

/** Reads a row's configuration back under the rules it was written with, whatever its profile. */
export function readConfiguration(row: {
	readonly endpoint: string;
	readonly allow_plaintext_lan: number;
	readonly format: string | null;
	readonly model: string | null;
	readonly settings: string;
	readonly training: string;
}): AiInstanceConfiguration {
	const settings: unknown = JSON.parse(row.settings);
	const allowPlaintextLan = row.allow_plaintext_lan === 1;
	const { endpoint, format, model, training } = row;
	const value = stored({ endpoint, format, model, settings, training, allowPlaintextLan });
	if (value.settings !== row.settings) return refuse("AI_INSTANCE_UNAVAILABLE");
	return Object.freeze({
		endpoint: value.endpoint,
		format: value.format,
		model: value.model,
		settings: deepFreeze(settings as AiInstanceSettings),
		training: value.training,
		allowPlaintextLan,
	});
}

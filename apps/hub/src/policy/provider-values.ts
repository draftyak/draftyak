import { createHash } from "node:crypto";
import { DataClass, type HubDataClass } from "@draftyak/protocol/data-class";
import { RoutingDestination } from "@draftyak/protocol/entities/routing";
import { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { DisplayName } from "@draftyak/protocol/pairing";
import { Ulid } from "@draftyak/protocol/scalars";
import { fields } from "../jobs/values.ts";
import { OWN_ENDPOINTS } from "../plugins/broker/ai/endpoints.ts";

export const PROVIDER_CONSENT_VERSION = 1;
export type ProviderContentClass = Extract<HubDataClass, "gmail.content" | "slack.content">;
export type ProviderEndpointDestination = Extract<
	RoutingDestination,
	"local" | "local-network" | "cloud"
>;
/**
 * What becomes of content there, in the words the owner is shown. `cloud` is any public address
 * that the hub doesn't know as the provider's own, whatever its owner declares about training.
 */
export type ProviderDestination = Extract<
	RoutingDestination,
	"local" | "local-network" | "cloud-no-train" | "cloud-consumer-plan" | "cloud"
>;
export type ProviderConsentProvider = ProviderContentClass extends `${infer Area}.content`
	? Area
	: never;
const contentClasses: ReadonlySet<ProviderContentClass> = new Set([
	"gmail.content",
	"slack.content",
]);
const endpointDestinations: ReadonlySet<ProviderEndpointDestination> = new Set([
	"local",
	"local-network",
	"cloud",
]);
const providerDestinations: ReadonlySet<ProviderDestination> = new Set([
	"local",
	"local-network",
	"cloud-no-train",
	"cloud-consumer-plan",
	"cloud",
]);
/** The profile of a plan sold to people; its content rules are the plan's, not an API's. */
export const CONSUMER_PLAN_PROFILE: AiProfile = "responses-plan-v1";
/** Native configuration data only; no field grants broker or account authority. */
export interface ProviderConsentTarget {
	readonly accountId: string;
	readonly instanceId: string;
	readonly profileId: string;
	readonly provider: ProviderConsentProvider;
	readonly providerName: string;
	readonly endpoint: string;
	/** Where the endpoint led when the owner chose; anywhere else is another provider. */
	readonly destination: ProviderDestination;
	readonly training: TrainingPosture;
}
export interface ProviderConsentAcknowledgement {
	readonly providerNamed: boolean;
	readonly trainingOffAcknowledged: boolean;
}
export class ProviderPolicyError extends Error {
	readonly code = "PROVIDER_POLICY_REFUSED";
	constructor() {
		super("Provider policy refused");
		this.name = "ProviderPolicyError";
	}
}
const refused = (): ProviderPolicyError => new ProviderPolicyError();
const targetKeys = [
	"accountId",
	"instanceId",
	"profileId",
	"provider",
	"providerName",
	"endpoint",
	"destination",
	"training",
] as const;

export function providerContentClass(provider: unknown): ProviderContentClass {
	if (typeof provider !== "string") throw refused();
	const parsed = DataClass.safeParse(`${provider}.content`);
	if (!parsed.success || !contentClasses.has(parsed.data as ProviderContentClass)) throw refused();
	return parsed.data as ProviderContentClass;
}

function checkedId(value: unknown): string {
	if (!Ulid.safeParse(value).success) throw refused();
	return value as string;
}
function text(value: unknown, max: number): string {
	if (
		typeof value !== "string" ||
		value.length < 1 ||
		value.length > max ||
		value.trim() !== value ||
		!/^[\x20-\x7e]+$/.test(value)
	)
		throw refused();
	return value;
}
export function captureProviderConsentTarget(input: unknown): ProviderConsentTarget {
	try {
		const data = fields(input, targetKeys);
		const endpoint = text(data.endpoint, 2048),
			url = new URL(endpoint);
		if (
			url.href !== endpoint ||
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			endpoint.includes("?") ||
			endpoint.includes("#")
		)
			throw refused();
		const contentClass = providerContentClass(data.provider);
		if (typeof data.training !== "string") throw refused();
		const training = TrainingPosture.safeParse(data.training);
		if (
			!training.success ||
			!providerDestinations.has(data.destination as ProviderDestination) ||
			!DisplayName.safeParse(data.providerName).success
		)
			throw refused();
		return Object.freeze({
			accountId: checkedId(data.accountId),
			instanceId: checkedId(data.instanceId),
			profileId: text(data.profileId, 128),
			provider: contentClass === "gmail.content" ? "gmail" : "slack",
			// The approval's own rule for names: what the owner read is kept character for character.
			providerName: data.providerName as string,
			endpoint,
			destination: data.destination as ProviderDestination,
			training: training.data,
		});
	} catch {
		throw refused();
	}
}
export function captureProviderConsentAcknowledgement(
	input: unknown,
): ProviderConsentAcknowledgement {
	try {
		const data = fields(input, ["providerNamed", "trainingOffAcknowledged"]);
		if (
			typeof data.providerNamed !== "boolean" ||
			typeof data.trainingOffAcknowledged !== "boolean"
		)
			throw refused();
		return Object.freeze({
			providerNamed: data.providerNamed,
			trainingOffAcknowledged: data.trainingOffAcknowledged,
		});
	} catch {
		throw refused();
	}
}
/** Scope data for the existing native PinService; this function issues no proof. */
export function providerConsentPinScope(
	action: "set" | "revoke",
	input: ProviderConsentTarget,
	acknowledgementInput?: ProviderConsentAcknowledgement,
): string {
	try {
		const target = captureProviderConsentTarget(input);
		if (action !== "set" && action !== "revoke") throw refused();
		const ack =
			action === "set" ? captureProviderConsentAcknowledgement(acknowledgementInput) : null;
		return `provider.consent.${action}:${createHash("sha256")
			.update(canonicalize({ target, acknowledgement: ack }))
			.digest("hex")}`;
	} catch {
		throw refused();
	}
}
/**
 * What becomes of content sent to a provider whose endpoint leads there. Undefined for one that
 * may have none: it may train on it, takes it over the internet in the clear, or is a plan that
 * isn't in the cloud.
 */
export function providerDestination(
	{
		profileId,
		endpoint,
		training,
	}: Pick<ProviderConsentTarget, "profileId" | "endpoint" | "training">,
	leads: ProviderEndpointDestination,
): ProviderDestination | undefined {
	const plan = profileId === CONSUMER_PLAN_PROFILE;
	if (training !== "no-train") return undefined;
	if (leads !== "cloud") return plan ? undefined : leads;
	if (!endpoint.startsWith("https:")) return undefined;
	if (plan) return "cloud-consumer-plan";
	return endpoint === OWN_ENDPOINTS[profileId as AiProfile] ? "cloud-no-train" : "cloud";
}
/** Whether the hub itself would give this provider the destination that the target names. */
export function rightlyClassed(target: ProviderConsentTarget): boolean {
	const { destination } = target;
	const leads = destination === "local" || destination === "local-network" ? destination : "cloud";
	return providerDestination(target, leads) === destination;
}
/** Whether a provider like this could ever draft without being asked each time. */
export function draftsAlone(target: ProviderConsentTarget): boolean {
	return (
		(target.destination === "local" || target.destination === "cloud-no-train") &&
		rightlyClassed(target)
	);
}
/** A data-policy predicate, not permission: native grants and persistence are separate checks. */
export function providerRouteNeedsConsent(
	target: ProviderConsentTarget,
	destination: unknown,
): boolean {
	const data = captureProviderConsentTarget(target);
	if (data.training !== "no-train") throw refused();
	if (typeof destination !== "string") throw refused();
	const parsed = RoutingDestination.safeParse(destination);
	if (!parsed.success || !endpointDestinations.has(parsed.data as ProviderEndpointDestination))
		throw refused();
	return parsed.data !== "local";
}

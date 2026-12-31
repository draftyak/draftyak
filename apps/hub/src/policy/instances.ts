import { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { AI_HTTP_PROFILES, type AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { DisplayName } from "@draftyak/protocol/pairing";
import { fields, integer } from "../jobs/values.ts";
import type { EgressPolicy } from "../plugins/broker/network/index.ts";
import type { SqlReader } from "../store/store.ts";

/** One AI provider instance as its store has it now: no key, and no right to use it. */
export interface ProviderInstance {
	readonly id: string;
	/** Moves with every change to the instance. */
	readonly revision: number;
	readonly name: string;
	readonly profile: AiProfile;
	readonly endpoint: string;
	/** What the owner declared about training for this instance. */
	readonly training: TrainingPosture;
}
/** All that the policy approvals need from the store of provider instances. */
export interface ProviderInstances {
	/**
	 * One of this owner's instances; anybody else's reads as unknown. It is read in the caller's
	 * own transaction, so what is approved is what is stored.
	 */
	read(db: SqlReader, ownerUserId: string, instanceId: string): ProviderInstance | undefined;
	/** The network rules that requests to these providers follow. */
	network(): EgressPolicy;
}

/** A name that the approval window can't show as stored is refused, never shortened or changed. */
export function captureProviderInstance(raw: unknown, instanceId: string): ProviderInstance {
	const value = fields(raw, ["id", "revision", "name", "profile", "endpoint", "training"]);
	const profile = AI_HTTP_PROFILES.find((known) => known === value.profile);
	if (value.id !== instanceId || typeof value.endpoint !== "string" || profile === undefined)
		throw new Error("Provider instance unavailable");
	return Object.freeze({
		id: instanceId,
		revision: integer(value.revision, 1),
		name: DisplayName.parse(value.name),
		profile,
		endpoint: value.endpoint,
		training: TrainingPosture.parse(value.training),
	});
}

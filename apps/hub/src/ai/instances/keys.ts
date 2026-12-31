import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import {
	type CredentialKindRegistry,
	findProfileCredentialKind,
} from "../../credentials/registry.ts";
import { type CredentialActor, CredentialVault } from "../../credentials/vault.ts";
import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import { guard, refuse } from "./configuration.ts";
import type { AiInstance, AiInstanceReads } from "./store.ts";

/** An instance that takes a key from its owner, and whether that would be its first one. */
export interface KeyedAiInstance {
	readonly instance: AiInstance;
	readonly intent: "set" | "replace";
}
/** The keys that owners enter themselves. None of them comes back out of here. */
export interface AiInstanceKeys {
	/**
	 * Refuses an instance that takes no key: one that is being removed, one that would get it
	 * unencrypted, one whose plugin the hub doesn't have for its profile, and one that signs in by a
	 * way of its own.
	 */
	find(db: SqlReader, ownerUserId: string, id: string): KeyedAiInstance;
	/** Makes `key`, in visible ASCII, the instance's only one, in the caller's transaction. */
	set(
		tx: SqlTransaction,
		ownerUserId: string,
		id: string,
		key: Uint8Array,
		actor: CredentialActor,
	): void;
}
export interface AiInstanceKeyParts {
	readonly instances: Pick<AiInstanceReads, "get">;
	readonly vault: CredentialVault;
	/** The session's own registry, which may bring a kind of its own for a profile. */
	readonly credentialKinds: CredentialKindRegistry | undefined;
	readonly serves: (pluginId: string, profile: string) => boolean;
}

const purgeOwner = CredentialVault.prototype.purgeOwnerInTransaction,
	createCredential = CredentialVault.prototype.createInTransaction;
const LIVE =
	"SELECT 1 FROM main.credentials WHERE owner_kind='provider' AND owner_id=? AND status IN('active','refreshing') LIMIT 1";

/** The key as the vault takes it. It is read in place: a copy would be left behind. */
const textOf = (key: Uint8Array): string =>
	Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString("latin1");

export function createAiInstanceKeys(parts: AiInstanceKeyParts): AiInstanceKeys {
	const { instances, vault, credentialKinds, serves } = parts;
	const signsIn = (profile: string): boolean =>
		credentialKinds !== undefined &&
		findProfileCredentialKind(credentialKinds, profile as AiProfile) !== undefined;
	const find = (db: SqlReader, ownerUserId: string, id: string): KeyedAiInstance =>
		guard("AI_INSTANCE_UNAVAILABLE", () => {
			const instance = instances.get(db, ownerUserId, id) ?? refuse("AI_INSTANCE_NOT_FOUND");
			if (instance.state === "removing") return refuse("AI_INSTANCE_STALE");
			if (!serves(instance.pluginId, instance.profile) || signsIn(instance.profile))
				return refuse("AI_INSTANCE_PROFILE_REFUSED");
			if (!instance.endpoint.startsWith("https:")) return refuse("AI_INSTANCE_ENDPOINT_REFUSED");
			const intent = db.get(LIVE, [instance.id]) === undefined ? "set" : "replace";
			return Object.freeze({ instance, intent });
		});
	return Object.freeze<AiInstanceKeys>({
		find,
		set: (tx, ownerUserId, id, key, actor) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				const { instance } = find(tx, ownerUserId, id);
				const owner = { ownerKind: "provider", ownerId: instance.id } as const;
				// Also ends the requests that still use the last key.
				purgeOwner.call(vault, tx, owner, actor);
				createCredential.call(
					vault,
					tx,
					{ ...owner, kind: "provider-key" },
					{ kind: "provider-key", key: textOf(key) },
					actor,
				);
			}),
	});
}

import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { Authorizer, assertAuthorizerStore } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { CredentialActor } from "../../credentials/vault.ts";
import type { DeviceGrant } from "../../identity/devices.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import type { AiProfileDestination } from "../../plugins/broker/ai/index.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import {
	type AiInstanceConfiguration,
	AiInstanceError,
	type AiInstanceErrorCode,
	type AiInstanceFormat,
	refuse,
} from "./configuration.ts";
import type { NativeAiInstances } from "./service.ts";
import { type AiInstance, MAX_AI_INSTANCES } from "./store.ts";

/** A server of the owner's own, by its address and the way it takes a request. */
export interface ProviderServer {
	readonly endpoint: string;
	readonly format: AiInstanceFormat;
	/** The owner accepted that drafts cross the local network unencrypted. */
	readonly allowPlaintextLan: boolean;
}
export interface NewProvider {
	readonly name: string;
	readonly pluginId: string;
	readonly profile: string;
	readonly model: string | null;
	readonly training: TrainingPosture;
	/** Null for a profile that has an address of its own. */
	readonly server: ProviderServer | null;
}
/**
 * What is left out stays as it is. Another address deletes the key, which was for the last one, and
 * without an answer about training it counts as one that may train. Another address or another
 * answer ends every account's choice of the provider and all that it was allowed.
 */
export interface ProviderChange {
	/** The revision that the owner looked at. */
	readonly configurationRevision: number;
	readonly model?: string | null | undefined;
	readonly training?: TrainingPosture | undefined;
	readonly server?: ProviderServer | undefined;
}

/**
 * `stale`: the hub holds something newer than what the owner looked at, or nothing any more.
 * `invalid`: it doesn't accept the name, the model or the address. `limit`: it holds as many
 * providers as it can.
 */
export type ProviderRefusal = "stale" | "invalid" | "limit";
export type ProviderSaved =
	| { readonly outcome: "saved"; readonly instance: AiInstance }
	| { readonly outcome: ProviderRefusal };
export type ProviderRemoved =
	| { readonly outcome: "removed"; readonly notices: readonly string[] }
	| { readonly outcome: "stale" };

/**
 * Adds, changes and removes the owner's model providers for a confirmed device with the admin
 * right, which is checked in the very transaction that makes the change. None of it needs a PIN or
 * touches a key: that has an approval of its own.
 */
export interface AiInstanceAdmin {
	create(peer: NativeDevicePeer, provider: NewProvider): ProviderSaved;
	change(peer: NativeDevicePeer, id: string, change: ProviderChange): ProviderSaved;
	/**
	 * Takes the provider out of use at once, waits for its credential kinds and then deletes it with
	 * its keys. The end of the device's connection doesn't stop that; the loss of its right does.
	 * When it fails, the provider stays out of use, and its removal can be asked for again. The
	 * notices of a finished removal are given again for as long as the hub runs, for a device that
	 * never got them.
	 */
	remove(peer: NativeDevicePeer, id: string): Promise<ProviderRemoved>;
}

const OUTCOMES: Partial<Readonly<Record<AiInstanceErrorCode, ProviderRefusal>>> = Object.freeze({
	AI_INSTANCE_INVALID: "invalid",
	AI_INSTANCE_PROFILE_REFUSED: "invalid",
	AI_INSTANCE_ENDPOINT_REFUSED: "invalid",
	AI_INSTANCE_PLAINTEXT_LAN: "invalid",
	AI_INSTANCE_LIMIT: "limit",
	AI_INSTANCE_NOT_FOUND: "stale",
	AI_INSTANCE_STALE: "stale",
});
const read = HubStore.prototype.read,
	write = HubStore.prototype.write;
const requirePeer = Authorizer.prototype.requirePeerDevice,
	requireDevice = Authorizer.prototype.requireDevice;

/** What the owner is told of a refusal; anything else is a failure and is thrown on. */
function outcomeOf(error: unknown): ProviderRefusal {
	const outcome = error instanceof AiInstanceError ? OUTCOMES[error.code] : undefined;
	if (outcome === undefined) throw error;
	return outcome;
}
type Address = Pick<AiInstanceConfiguration, "endpoint" | "format" | "allowPlaintextLan">;
/** A profile's own address, or the server that the owner has to name for one without. */
function addressOf(
	destination: AiProfileDestination | undefined,
	server: ProviderServer | null,
): Address {
	if (destination === undefined) return refuse("AI_INSTANCE_PROFILE_REFUSED");
	if (destination.kind === "owner") return server ?? refuse("AI_INSTANCE_INVALID");
	if (server !== null) return refuse("AI_INSTANCE_INVALID");
	return { endpoint: destination.endpoint, format: null, allowPlaintextLan: false };
}
const actorOf = ({ deviceId }: DeviceGrant): CredentialActor =>
	Object.freeze({ kind: "device", id: deviceId });

/** `changed` hears of every instance whose drafts and waiting key approvals no longer fit. */
export function createAiInstanceAdmin(
	session: HubSession,
	instances: NativeAiInstances,
	changed: (instanceId: string) => void,
): AiInstanceAdmin {
	assertHubSessionAdmission(session);
	const { store } = session;
	const { records } = instances;
	const authorizer = new Authorizer(session.devices);
	assertAuthorizerStore(authorizer, store);
	/** The notices of the newest removals. */
	const finished = new Map<
		string,
		{ readonly owner: string; readonly notices: readonly string[] }
	>();

	const admin = (db: SqlReader, peer: NativeDevicePeer): DeviceGrant => {
		assertHubSessionAdmission(session);
		return requirePeer.call(authorizer, db, peer, "admin");
	};
	/** The same right of a device whose connection may be over. */
	const stillAdmin = (db: SqlReader, deviceId: string): DeviceGrant => {
		assertHubSessionAdmission(session);
		return requireDevice.call(authorizer, db, deviceId, "admin");
	};
	const save = (
		peer: NativeDevicePeer,
		work: (tx: SqlTransaction, owner: string, actor: CredentialActor) => AiInstance,
	): ProviderSaved => {
		try {
			const instance = write.call(store, (tx: SqlTransaction) => {
				const grant = admin(tx, peer);
				const saved = work(tx, grant.ownerUserId, actorOf(grant));
				// The write has ended the first check, so the right is asked for once more.
				if (admin(tx, peer).ownerUserId !== grant.ownerUserId) refuse("AI_INSTANCE_UNAVAILABLE");
				return saved;
			}) as AiInstance;
			return Object.freeze({ outcome: "saved", instance });
		} catch (error) {
			return Object.freeze({ outcome: outcomeOf(error) });
		}
	};
	/** A hub that is closing has dropped every waiting approval already. */
	const release = (id: string): void => {
		try {
			changed(id);
		} catch {
			/* The change stands. */
		}
	};
	const keep = (id: string, owner: string, notices: readonly string[]): void => {
		finished.set(id, { owner, notices });
		for (const oldest of finished.keys()) {
			if (finished.size <= MAX_AI_INSTANCES) break;
			finished.delete(oldest);
		}
	};

	return Object.freeze<AiInstanceAdmin>({
		create: (peer, { name, pluginId, profile, model, training, server }) =>
			save(peer, (tx, owner, actor) =>
				records.create(
					tx,
					owner,
					{
						...{ pluginId, providerName: name, profile, model, training },
						...addressOf(instances.offers(pluginId, profile), server),
						settings: {},
					},
					actor,
				),
			),
		change(peer, id, { configurationRevision, model, training, server }) {
			let before = 0;
			const answer = save(peer, (tx, owner, actor) => {
				const held = records.get(tx, owner, id) ?? refuse("AI_INSTANCE_NOT_FOUND");
				before = held.configurationRevision;
				const { endpoint, format, allowPlaintextLan, settings } = held;
				const moved = server !== undefined && server.endpoint !== endpoint;
				return records.configure(
					tx,
					owner,
					id,
					configurationRevision,
					{
						...(server ?? { endpoint, format, allowPlaintextLan }),
						settings,
						model: model === undefined ? held.model : model,
						training: training ?? (moved ? "may-train" : held.training),
					},
					actor,
				);
			});
			if (answer.outcome === "saved" && answer.instance.configurationRevision !== before)
				release(id);
			return answer;
		},
		async remove(peer, id) {
			const { ownerUserId: owner, deviceId } = read.call(store, (db: SqlReader) =>
				admin(db, peer),
			) as DeviceGrant;
			const done = finished.get(id);
			if (done?.owner === owner)
				return Object.freeze({ outcome: "removed", notices: done.notices });
			const removing = (): boolean =>
				read.call(
					store,
					(db: SqlReader) => records.get(db, owner, id)?.state === "removing",
				) as boolean;
			let waited = false;
			/** Runs in the step before the wait and in the one after it. */
			const authorize = (tx: SqlTransaction): void => {
				const grant = waited ? stillAdmin(tx, deviceId) : admin(tx, peer);
				waited = true;
				if (grant.ownerUserId !== owner) refuse("AI_INSTANCE_UNAVAILABLE");
			};
			try {
				const removal = instances.remove(owner, id, authorize, { kind: "device", id: deviceId });
				void removal.catch(() => undefined);
				// Its first step is over, so it can get no key any more. A refused removal ends nothing.
				if (removing()) release(id);
				const notices = await removal;
				keep(id, owner, notices);
				return Object.freeze({ outcome: "removed", notices });
			} catch (error) {
				if (outcomeOf(error) !== "stale") throw error;
				return Object.freeze({ outcome: "stale" });
			}
		},
	});
}

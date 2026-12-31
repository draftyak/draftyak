import {
	type AiInstanceDestination,
	aiInstanceDestination,
} from "../ai/instances/configuration.ts";
import type { AiInstance, AiInstanceReads, AiInstanceState } from "../ai/instances/store.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { assertHubSessionAdmission, type HubSession } from "../lifecycle/session.ts";
import { HubStore } from "../store/store.ts";

/** What a paired device sees of an instance: no setting, and nothing about its credential. */
export interface AiInstanceView {
	readonly id: string;
	readonly name: string;
	readonly pluginId: string;
	readonly profile: string;
	readonly endpoint: string;
	readonly model: string | null;
	readonly training: AiInstance["training"];
	readonly configurationRevision: number;
	readonly state: AiInstanceState;
	/** Null for a server known by name, whose place the hub looks up before each draft. */
	readonly destination: AiInstanceDestination | null;
}
export interface AiInstanceList {
	readonly instances: readonly AiInstanceView[];
}
export interface AiInstanceListHandle {
	/** The owner's instances, oldest first. */
	get(peer: NativeDevicePeer): AiInstanceList;
}

const read = HubStore.prototype.read;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertCurrent = Authorizer.prototype.assertCurrentGrant;

export const aiInstanceView = (instance: AiInstance): AiInstanceView =>
	Object.freeze({
		id: instance.id,
		name: instance.providerName,
		pluginId: instance.pluginId,
		profile: instance.profile,
		endpoint: instance.endpoint,
		model: instance.model,
		training: instance.training,
		configurationRevision: instance.configurationRevision,
		state: instance.state,
		destination: aiInstanceDestination(instance),
	});

/** Shows the owner's instances to the owner's own devices. It changes nothing. */
export function createAiInstanceList(
	session: HubSession,
	instances: Pick<AiInstanceReads, "list">,
): AiInstanceListHandle {
	assertHubSessionAdmission(session);
	const { store } = session;
	const authorizer = new Authorizer(session.devices);
	const live = (): void => {
		assertHubSessionAdmission(session);
		assertAuthorizerStore(authorizer, store);
	};
	live();
	return Object.freeze({
		get(peer: NativeDevicePeer): AiInstanceList {
			live();
			return (read<AiInstanceList>).call(store, (db) => {
				const grant = requirePeer.call(authorizer, db, peer, "read");
				const list = Object.freeze(instances.list(db, grant.ownerUserId).map(aiInstanceView));
				assertCurrent.call(authorizer, db, grant);
				live();
				return Object.freeze({ instances: list });
			});
		},
	});
}

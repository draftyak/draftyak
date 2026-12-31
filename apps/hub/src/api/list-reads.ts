import type { DeviceCapability, KeyClass } from "@draftyak/protocol/entities/device";
import { AuditChain, type AuditPage } from "../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { effectiveCapabilities } from "../authz/decide.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { type DeviceFacts, DeviceRegistry } from "../identity/devices.ts";
import {
	assertHubSessionAdmission,
	type HubSession,
	openNativePlugins,
} from "../lifecycle/session.ts";
import { openedNativePluginRegistry, PluginRegistryError } from "../plugins/registry/index.ts";
import { HubStore, type SqlReader } from "../store/store.ts";
import { type PluginList, pluginList } from "./list-plugins.ts";

/** A paired device. capabilities is what it may do now, so it is empty until confirmed. */
export interface DeviceRecord {
	readonly id: string;
	readonly name: string;
	readonly keyClass: KeyClass | null;
	readonly capabilities: readonly DeviceCapability[];
	readonly confirmedEpoch: number | null;
	readonly revoked: boolean;
	readonly pairedAt: number;
	/** Hash of the public key that its client certificate must hold. */
	readonly spkiSha256: string;
	/** The public key that verifies its approvals. */
	readonly approvalKey: string;
}
export interface DevicePage {
	readonly epoch: number;
	readonly devices: readonly DeviceRecord[];
	readonly nextId: string | null;
}
export interface NativeListReads {
	pageDevices(peer: NativeDevicePeer, afterId: string | null): DevicePage;
	/** Refuses until the plugin registry is open. Asking opens it, but doesn't wait for that. */
	listPlugins(peer: NativeDevicePeer): PluginList;
	/** Undefined when beforeId is not the id of an event. */
	pageAudit(peer: NativeDevicePeer, beforeId: string | null): AuditPage | undefined;
}

const read = HubStore.prototype.read;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertCurrent = Authorizer.prototype.assertCurrentGrant;
const pageOfDevices = DeviceRegistry.prototype.page;
const pageOfAudit = AuditChain.prototype.page;

function recordOf(facts: DeviceFacts): DeviceRecord {
	return Object.freeze({
		id: facts.deviceId,
		name: facts.name,
		keyClass: facts.keyClass,
		capabilities: effectiveCapabilities(facts),
		confirmedEpoch: facts.confirmedEpoch,
		revoked: facts.revoked,
		pairedAt: facts.pairedAt,
		spkiSha256: facts.spkiSha256,
		approvalKey: facts.approvalKey,
	});
}

/** The owner's devices, the plugins and the audit log, for a device that may administer the hub. */
export function createNativeListReads(session: HubSession): NativeListReads {
	assertHubSessionAdmission(session);
	const { store, audit, devices } = session;
	const authorizer = new Authorizer(devices);
	const live = (): void => {
		assertHubSessionAdmission(session);
		assertAuthorizerStore(authorizer, store);
	};
	live();
	/** The caller's rights and the page come from one unchanged state of the store. */
	function administered<T>(peer: NativeDevicePeer, page: (db: SqlReader) => T): T {
		live();
		return (read<T>).call(store, (db) => {
			const grant = requirePeer.call(authorizer, db, peer, "admin");
			const result = page(db);
			assertCurrent.call(authorizer, db, grant);
			live();
			return result;
		});
	}
	return Object.freeze({
		pageDevices(peer: NativeDevicePeer, afterId: string | null): DevicePage {
			return administered(peer, (db) => {
				const page = pageOfDevices.call(devices, db, afterId);
				const records = page.devices.map(recordOf);
				return Object.freeze({
					epoch: page.epoch,
					devices: Object.freeze(records),
					nextId: page.more ? (records.at(-1)?.id ?? null) : null,
				});
			});
		},
		listPlugins(peer: NativeDevicePeer): PluginList {
			return administered(peer, (db) => {
				// Whoever looks at the plugins again gets another try after an opening that failed.
				openNativePlugins(session);
				const registry = openedNativePluginRegistry(session);
				if (!registry) throw new PluginRegistryError("unavailable");
				return pluginList(registry, db);
			});
		},
		pageAudit(peer: NativeDevicePeer, beforeId: string | null): AuditPage | undefined {
			return administered(peer, (db) => pageOfAudit.call(audit, db, beforeId));
		},
	});
}

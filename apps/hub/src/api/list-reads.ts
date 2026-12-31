import type { DeviceCapability, KeyClass } from "@draftyak/protocol/entities/device";
import type { PluginErrorCode } from "@draftyak/protocol/errors";
import { AuditChain, type AuditPage } from "../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { effectiveCapabilities } from "../authz/decide.ts";
import { AuthzError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { readGmailSyncState } from "../channels/gmail/cursor.ts";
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
/** How current the hub's copy of a connected mailbox is. */
export interface MailboxRecord {
	readonly accountId: string;
	readonly generation: number;
	/** When the hub last had everything that Gmail holds; null until the first time. */
	readonly syncedAt: number | null;
	/** Why the hub no longer asks for mail. Only connecting the mailbox again ends that. */
	readonly stopCode: PluginErrorCode | null;
}
export interface MailboxPage {
	readonly mailboxes: readonly MailboxRecord[];
	readonly nextId: string | null;
}
export interface NativeListReads {
	pageDevices(peer: NativeDevicePeer, afterId: string | null): DevicePage;
	/** Refuses until the session has opened its plugin registry; it never opens it itself. */
	listPlugins(peer: NativeDevicePeer): PluginList;
	pageMailboxes(peer: NativeDevicePeer, afterId: string | null): MailboxPage;
	/** Undefined when beforeId is not the id of an event. */
	pageAudit(peer: NativeDevicePeer, beforeId: string | null): AuditPage | undefined;
}

const read = HubStore.prototype.read;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertCurrent = Authorizer.prototype.assertCurrentGrant;
const pageOfDevices = DeviceRegistry.prototype.page;
const pageOfAudit = AuditChain.prototype.page;

const PAGE_MAILBOXES = 50;
const MAILBOXES = `SELECT a.id AS accountId,a.generation FROM main.accounts a
 JOIN main.plugin_instances i ON i.id=a.plugin_instance_id AND i.plugin_id='channel-gmail'
 WHERE a.user_id=? AND a.id>? AND a.account_json IS NOT NULL ORDER BY a.id LIMIT ${PAGE_MAILBOXES + 1}`;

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

function mailboxes(db: SqlReader, userId: string, afterId: string | null): MailboxPage {
	const rows = db.all<{ accountId: string; generation: number }>(MAILBOXES, [
		userId,
		afterId ?? "",
	]);
	const records = rows.slice(0, PAGE_MAILBOXES).map(({ accountId, generation }) => {
		const { syncedAt, stopCode } = readGmailSyncState(db, { accountId, userId, generation });
		return Object.freeze({ accountId, generation, syncedAt, stopCode });
	});
	return Object.freeze({
		mailboxes: Object.freeze(records),
		nextId: rows.length > PAGE_MAILBOXES ? (records.at(-1)?.accountId ?? null) : null,
	});
}

/**
 * The owner's devices, the plugins, the audit log and the mailboxes. All but the mailboxes need the
 * right to administer the hub.
 */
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
	function allowed<T>(
		peer: NativeDevicePeer,
		capability: "read" | "admin",
		page: (db: SqlReader, ownerId: string) => T,
	): T {
		live();
		return (read<T>).call(store, (db) => {
			const grant = requirePeer.call(authorizer, db, peer, capability);
			if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
			const result = page(db, grant.ownerUserId);
			assertCurrent.call(authorizer, db, grant);
			live();
			return result;
		});
	}
	return Object.freeze({
		pageDevices(peer: NativeDevicePeer, afterId: string | null): DevicePage {
			return allowed(peer, "admin", (db) => {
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
			return allowed(peer, "admin", (db) => {
				// Whoever looks at the plugins again gets another try after an opening that failed.
				openNativePlugins(session);
				const registry = openedNativePluginRegistry(session);
				if (!registry) throw new PluginRegistryError("unavailable");
				return pluginList(registry, db);
			});
		},
		pageAudit(peer: NativeDevicePeer, beforeId: string | null): AuditPage | undefined {
			return allowed(peer, "admin", (db) => pageOfAudit.call(audit, db, beforeId));
		},
		pageMailboxes(peer: NativeDevicePeer, afterId: string | null): MailboxPage {
			return allowed(peer, "read", (db, ownerId) => mailboxes(db, ownerId, afterId));
		},
	});
}

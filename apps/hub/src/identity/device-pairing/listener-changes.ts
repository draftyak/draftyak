import { createHash } from "node:crypto";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Authorizer } from "../../authz/authorizer.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { newId } from "../../kernel/ids.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import { assertStoreTransaction, type SqlTransaction } from "../../store/store.ts";
import { NativeAdminError } from "../admin-errors.ts";
import { dataCopy } from "../challenges-support.ts";
import type { AuthorityState } from "../devices.ts";
import { PinError, type PinProof } from "../pin.ts";
import { advertisable, bindable, hostPort, MAX_DEVICE_BINDS } from "./addresses.ts";
import { deviceListeners } from "./listener-record.ts";

export type DeviceListenerChange =
	| { readonly kind: "bind"; readonly address: string; readonly port: number }
	/** The whole setting; an empty list clears it. */
	| { readonly kind: "advertise"; readonly addresses: readonly string[] };
export type DeviceListenerActor =
	| { readonly kind: "device"; readonly peer: NativeDevicePeer }
	| { readonly kind: "cli" };

interface Authority {
	readonly state: AuthorityState;
	readonly user: string;
	readonly actor:
		| { readonly kind: "device"; readonly id: string }
		| { readonly kind: "cli"; readonly id: null };
}

const followers = new WeakMap<HubSession, () => unknown>();
const generations = new WeakMap<HubSession, number>();
/** Another number after every change in this session, also after one that a later one undid. */
export const deviceListenerGeneration = (session: HubSession): number =>
	generations.get(session) ?? 0;

function guarded<T>(session: HubSession, tx: SqlTransaction, work: () => T): T {
	try {
		assertHubSessionAdmission(session);
		assertStoreTransaction(session.store, tx);
		return work();
	} catch (error) {
		if (
			!types.isProxy(error) &&
			(error instanceof AuthzError ||
				error instanceof PinError ||
				error instanceof NativeAdminError)
		)
			throw error;
		throw new NativeAdminError("UNAVAILABLE");
	}
}

/** Plain data only, whose own form is already valid; what it may name is checked when it's applied. */
function snapshot(raw: unknown): DeviceListenerChange {
	try {
		const { kind, address, port, addresses, ...rest } = dataCopy(raw) as Record<string, unknown>;
		if (Object.keys(rest).length === 0) {
			if (
				kind === "bind" &&
				addresses === undefined &&
				typeof address === "string" &&
				typeof port === "number" &&
				bindable(address, port)
			)
				return { kind, address, port };
			if (
				kind === "advertise" &&
				address === undefined &&
				port === undefined &&
				Array.isArray(addresses) &&
				addresses.every((value): value is string => typeof value === "string")
			)
				return { kind, addresses };
		}
	} catch {
		/* Refused below. */
	}
	throw new NativeAdminError("INVALID_REQUEST");
}

/** A PIN proof made for this scope covers this one change in this epoch, and nothing else. */
export function listenerChangePinScope(epoch: number, change: DeviceListenerChange): string {
	const text = canonicalize({ epoch, change: snapshot(change) });
	return `access.device-listener:${createHash("sha256").update(text).digest("hex")}`;
}

function authority(session: HubSession, tx: SqlTransaction, by: DeviceListenerActor): Authority {
	const state = session.devices.state(tx);
	if (!state.bootstrapDone || state.ownerUserId === null) throw new AuthzError("NOT_BOOTSTRAPPED");
	if (by.kind === "cli")
		return { state, user: state.ownerUserId, actor: { kind: "cli", id: null } };
	const grant = new Authorizer(session.devices).requirePeerDevice(tx, by.peer, "admin");
	if (grant.userId !== state.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
	return { state, user: grant.userId, actor: { kind: "device", id: grant.deviceId } };
}

function finish(
	session: HubSession,
	tx: SqlTransaction,
	by: Authority,
	action: string,
	refs: Readonly<Record<string, string>>,
	at: number,
): void {
	session.audit.append(tx, { id: newId(at), at, action, actor: by.actor, refs });
	generations.set(session, deviceListenerGeneration(session) + 1);
	// The caller's transaction is synchronous, so it has ended, either way, when this runs.
	queueMicrotask(() => followers.get(session)?.());
}

/**
 * Adds a bind or sets the advertised addresses in the caller's transaction, for a current admin
 * device or the local CLI. It only decides where the hub listens: a device still needs its own
 * certificate, and whatever PIN each operation asks for. Returns the bind's id.
 */
export function changeDeviceListeners(
	session: HubSession,
	tx: SqlTransaction,
	raw: DeviceListenerChange,
	actor: DeviceListenerActor,
	proof: PinProof,
): string | undefined {
	return guarded(session, tx, () => {
		const change = snapshot(raw),
			by = authority(session, tx, actor),
			{ epoch } = by.state;
		session.pins.consume(tx, proof, by.user, listenerChangePinScope(epoch, change));
		const { binds } = deviceListeners(tx, by.state),
			at = Date.now();
		if (change.kind === "bind") {
			const { address, port } = change;
			const existing = binds.find((bind) => bind.address === address && bind.port === port);
			if (existing) return existing.id;
			if (binds.length >= MAX_DEVICE_BINDS) throw new NativeAdminError("INVALID_REQUEST");
			tx.run("DELETE FROM main.device_listener_binds WHERE epoch<>?", [epoch]);
			const id = newId(at);
			tx.run(
				"INSERT INTO main.device_listener_binds(id,epoch,address,port,added_at) VALUES(?,?,?,?,?)",
				[id, epoch, address, port, at],
			);
			finish(session, tx, by, "access.bind_address_added", { bind: id }, at);
			return id;
		}
		const listeners = binds.map(({ address, port }) => hostPort(address, port));
		tx.run("DELETE FROM main.device_listener_advertised");
		if (change.addresses.length > 0) {
			if (!advertisable(change.addresses, listeners, session.identity))
				throw new NativeAdminError("INVALID_REQUEST");
			tx.run(
				"INSERT INTO main.device_listener_advertised(singleton,epoch,addresses,set_at) VALUES(1,?,?,?)",
				[epoch, JSON.stringify(change.addresses), at],
			);
		}
		finish(session, tx, by, "access.advertised_addresses_set", {}, at);
		return undefined;
	});
}

/** Removing a bind only tightens, so it needs current admin authority but no PIN. */
export function removeDeviceBind(
	session: HubSession,
	tx: SqlTransaction,
	id: string,
	actor: DeviceListenerActor,
): void {
	guarded(session, tx, () => {
		const by = authority(session, tx, actor);
		if (!deviceListeners(tx, by.state).binds.some((bind) => bind.id === id))
			throw new NativeAdminError("NOT_FOUND");
		tx.run("DELETE FROM main.device_listener_binds WHERE id=?", [id]);
		finish(session, tx, by, "access.bind_address_removed", { bind: id }, Date.now());
	});
}

/** The one place that opens this session's listeners hears of each change here. */
export function followDeviceListeners(session: HubSession, follow: () => unknown): void {
	followers.set(session, follow);
}
/** Matches this session's open listeners to the record and to the addresses its computer has now. */
export async function settleDeviceListeners(session: HubSession): Promise<void> {
	await followers.get(session)?.();
}

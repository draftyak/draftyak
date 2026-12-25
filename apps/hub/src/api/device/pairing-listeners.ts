import type { TLSSocket } from "node:tls";
import {
	type NativeDevicePeer,
	NativeDeviceTls,
	NativeListenError,
	type NativeListenFailure,
} from "../../authz/native-peer.ts";
import { NativeAdminError } from "../../identity/admin-errors.ts";
import type { DeviceBind } from "../../identity/device-pairing/addresses.ts";
import {
	followDeviceListeners,
	removeDeviceBind,
} from "../../identity/device-pairing/listener-changes.ts";
import { deviceListeners } from "../../identity/device-pairing/listener-record.ts";
import { onThisComputer, usedOnThisComputer } from "../../identity/device-pairing/this-computer.ts";
import type { HubSession } from "../../lifecycle/session.ts";

export interface PairingListenerStatus {
	readonly id: string;
	readonly address: string;
	readonly port: number;
	readonly state: "listening" | NativeListenFailure;
	/** Whether a device ever connected here. A firewall that drops them leaves no other trace. */
	readonly reached: boolean;
}
export interface PairingListeners {
	/** Matches the open listeners to the record; it reports what it can't open and never fails. */
	settle(): Promise<void>;
	/** In the order in which an admin added them. */
	status(): readonly PairingListenerStatus[];
	/**
	 * Takes an address away for an admin's device and closes it with every connection made there.
	 * False when the record has no such address.
	 */
	remove(peer: NativeDevicePeer, id: string): Promise<boolean>;
	close(): Promise<void>;
}

interface Listener {
	readonly bind: DeviceBind;
	readonly tls: NativeDeviceTls | undefined;
	readonly state: () => PairingListenerStatus["state"];
	readonly reached: () => boolean;
}

const RETRY_MS = 30_000;

/**
 * Keeps a device listener open at each address an admin recorded, beside the hub's loopback one and
 * under the same TLS and device checks. It tries again what it can't open, and never listens at
 * another address or port instead.
 */
export function openPairingListeners(
	session: HubSession,
	onPeer: (peer: NativeDevicePeer, socket: TLSSocket) => void,
): PairingListeners {
	const held = new Map<string, Listener>();
	let closed = false,
		changed = false,
		settling: Promise<void> | undefined,
		retry: ReturnType<typeof setTimeout> | undefined;

	const recorded = (): readonly DeviceBind[] =>
		session.store.read((db) => deviceListeners(db, session.devices.state(db))).binds;

	const later = (): void => {
		clearTimeout(retry);
		if (closed) return;
		retry = setTimeout(settle, RETRY_MS);
		retry.unref();
	};
	const open = async (bind: DeviceBind): Promise<void> => {
		// One that the system ended may still be closing.
		await held.get(bind.id)?.tls?.close();
		let tls: NativeDeviceTls | undefined,
			state: PairingListenerStatus["state"] = "address-missing",
			reached = false;
		const here = onThisComputer(bind.address);
		if (here && (await usedOnThisComputer(bind.address, bind.port))) state = "in-use";
		else if (here)
			try {
				tls = new NativeDeviceTls(session.devices, session.identity, (peer, socket) => {
					if (closed || !recorded().some(({ id }) => id === bind.id)) return void socket.destroy();
					reached = true;
					onPeer(peer, socket);
				});
				await tls.listen(bind, () => {
					state = "failed";
					void tls?.close();
					later();
				});
				state = "listening";
			} catch (error) {
				state = error instanceof NativeListenError ? error.failure : "failed";
				await tls?.close();
			}
		held.set(bind.id, { bind, tls, state: () => state, reached: () => reached });
	};
	/** One pass over the record. Returns whether something still has to be opened. */
	const pass = async (): Promise<boolean> => {
		let binds: readonly DeviceBind[] = [],
			read = false;
		try {
			binds = recorded();
			read = true;
		} catch {
			/* A record that can't be read keeps nothing open. */
		}
		const stale = [...held.values()].filter(
			({ bind, state }) =>
				!binds.some(({ id }) => id === bind.id) ||
				(state() === "listening" && !onThisComputer(bind.address)),
		);
		for (const { bind } of stale) held.delete(bind.id);
		await Promise.all(stale.map(({ tls }) => tls?.close()));
		await Promise.all(binds.filter(({ id }) => held.get(id)?.state() !== "listening").map(open));
		return !read || [...held.values()].some(({ state }) => state() !== "listening");
	};
	const run = async (): Promise<void> => {
		clearTimeout(retry);
		let waiting = false;
		while (changed && !closed) {
			changed = false;
			waiting = await pass().catch(() => true);
		}
		// In the same turn as the last look at `changed`, so that no change is missed.
		settling = undefined;
		if (waiting) later();
	};
	const settle = (): Promise<void> => {
		changed = true;
		settling ??= run();
		return settling;
	};

	followDeviceListeners(session, settle);
	return Object.freeze({
		settle,
		status: () =>
			Object.freeze(
				[...held.values()]
					.sort((left, right) => (left.bind.id < right.bind.id ? -1 : 1))
					.map(({ bind: { id, address, port }, state, reached }) =>
						Object.freeze({ id, address, port, state: state(), reached: reached() }),
					),
			),
		async remove(peer: NativeDevicePeer, id: string): Promise<boolean> {
			try {
				session.store.write((tx) => removeDeviceBind(session, tx, id, { kind: "device", peer }));
			} catch (error) {
				if (error instanceof NativeAdminError && error.code === "NOT_FOUND") return false;
				throw error;
			}
			await settle();
			return true;
		},
		async close(): Promise<void> {
			closed = true;
			clearTimeout(retry);
			await settling;
			await Promise.all([...held.values()].map(({ tls }) => tls?.close()));
			held.clear();
		},
	});
}

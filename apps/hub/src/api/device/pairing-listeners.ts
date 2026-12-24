import { networkInterfaces } from "node:os";
import type { TLSSocket } from "node:tls";
import {
	type NativeDevicePeer,
	NativeDeviceTls,
	NativeListenError,
	type NativeListenFailure,
} from "../../authz/native-peer.ts";
import type { DeviceBind } from "../../identity/device-pairing/addresses.ts";
import { followDeviceListeners } from "../../identity/device-pairing/listener-changes.ts";
import { deviceListeners } from "../../identity/device-pairing/listener-record.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { addressFacts } from "../../plugins/broker/network/address-facts.ts";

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
	status(): readonly PairingListenerStatus[];
	close(): Promise<void>;
}

interface Listener {
	readonly bind: DeviceBind;
	readonly tls: NativeDeviceTls | undefined;
	readonly state: PairingListenerStatus["state"];
	readonly reached: () => boolean;
}

const RETRY_MS = 30_000;

function onThisMachine(address: string): boolean {
	if (addressFacts(address).locality === "loopback") return true;
	try {
		return Object.values(networkInterfaces()).some((entries) =>
			entries?.some((entry) => entry.address === address),
		);
	} catch {
		// Then opening the listener decides.
		return true;
	}
}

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

	const open = async (bind: DeviceBind): Promise<void> => {
		let tls: NativeDeviceTls | undefined,
			state: Listener["state"] = "address-missing",
			reached = false;
		if (onThisMachine(bind.address))
			try {
				tls = new NativeDeviceTls(session.devices, session.identity, (peer, socket) => {
					if (closed || !recorded().some(({ id }) => id === bind.id)) return void socket.destroy();
					reached = true;
					onPeer(peer, socket);
				});
				await tls.listen(bind);
				state = "listening";
			} catch (error) {
				state = error instanceof NativeListenError ? error.failure : "failed";
				await tls?.close();
			}
		held.set(bind.id, { bind, tls, state, reached: () => reached });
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
				(state === "listening" && !onThisMachine(bind.address)),
		);
		for (const { bind } of stale) held.delete(bind.id);
		await Promise.all(stale.map(({ tls }) => tls?.close()));
		await Promise.all(binds.filter(({ id }) => held.get(id)?.state !== "listening").map(open));
		return !read || [...held.values()].some(({ state }) => state !== "listening");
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
		if (!waiting || closed) return;
		retry = setTimeout(settle, RETRY_MS);
		retry.unref();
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
				[...held.values()].map(({ bind: { id, address, port }, state, reached }) =>
					Object.freeze({ id, address, port, state, reached: reached() }),
				),
			),
		async close(): Promise<void> {
			closed = true;
			clearTimeout(retry);
			await settling;
			await Promise.all([...held.values()].map(({ tls }) => tls?.close()));
			held.clear();
		},
	});
}

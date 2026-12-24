import type { TLSSocket } from "node:tls";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { effectiveCapabilities } from "../../authz/decide.ts";
import { type NativeDevicePeer, nativePeerSpki } from "../../authz/native-peer.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import type { SqlReader } from "../../store/store.ts";
import { DeviceRegistry } from "../devices.ts";

/** The longest a connection outlives a revocation whose writer didn't call `recheck`. */
export const RECHECK_MS = 1_000;

export interface DeviceConnections {
	/** Follows one accepted connection until it closes. */
	track(peer: NativeDevicePeer, socket: TLSSocket): void;
	/**
	 * Ends every connection whose device has since been revoked or lost a right it held. Whoever
	 * commits a revocation, an epoch change or a capability edit calls this right after the commit.
	 * The connection that asked for the change can still answer; the next check ends it as well.
	 */
	recheck(answering?: NativeDevicePeer): void;
	/** Stops following connections; the listener closes them itself. */
	close(): void;
}

interface Standing {
	readonly known: boolean;
	readonly revoked: boolean;
	readonly capabilities: readonly DeviceCapability[];
}
interface Tracked {
	readonly peer: NativeDevicePeer;
	readonly socket: TLSSocket;
	readonly spki: string;
	standing: Standing;
}
const registryTransport = DeviceRegistry.prototype.factsByTransport;

/** `endStream` closes the event stream on a socket and says whether there was one. */
export function createDeviceConnections(
	session: HubSession,
	endStream: (socket: TLSSocket, code: 1008 | 1011) => boolean,
): DeviceConnections {
	assertHubSessionAdmission(session);
	const { devices, store } = session;
	const tracked = new Set<Tracked>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let closed = false;
	const standing = (db: SqlReader, spki: string): Standing => {
		const facts = registryTransport.call(devices, db, spki);
		return {
			known: facts !== undefined,
			revoked: facts?.revoked ?? false,
			capabilities: facts ? effectiveCapabilities(facts) : [],
		};
	};
	const forget = (entry: Tracked): void => {
		tracked.delete(entry);
		if (tracked.size > 0) return;
		clearInterval(timer);
		timer = undefined;
	};
	const end = (entry: Tracked, code: 1008 | 1011): void => {
		forget(entry);
		let streamed = false;
		try {
			streamed = endStream(entry.socket, code);
		} catch {
			// The socket ends either way.
		}
		if (!streamed) entry.socket.destroy();
	};
	const recheck = (answering?: NativeDevicePeer): void => {
		if (closed || tracked.size === 0) return;
		const entries = [...tracked];
		let current: readonly Standing[];
		try {
			assertHubSessionAdmission(session);
			current = store.read((db) => entries.map((entry) => standing(db, entry.spki)));
		} catch {
			// Rights that can't be read can't be relied on.
			for (const entry of entries) end(entry, 1011);
			return;
		}
		for (const [index, entry] of entries.entries()) {
			if (entry.peer === answering) continue;
			const now = current[index];
			const before = entry.standing;
			if (
				!now ||
				(now.revoked && !before.revoked) ||
				(!now.known && before.known) ||
				before.capabilities.some((capability) => !now.capabilities.includes(capability))
			)
				end(entry, 1008);
			else entry.standing = now;
		}
	};
	return Object.freeze({
		track(peer: NativeDevicePeer, socket: TLSSocket): void {
			if (closed) throw new Error("Device connections are closed");
			const spki = nativePeerSpki(devices, peer);
			const entry: Tracked = {
				peer,
				socket,
				spki,
				standing: store.read((db) => standing(db, spki)),
			};
			tracked.add(entry);
			socket.once("close", () => forget(entry));
			timer ??= setInterval(() => recheck(), RECHECK_MS);
		},
		recheck,
		close(): void {
			closed = true;
			clearInterval(timer);
			timer = undefined;
			tracked.clear();
		},
	});
}

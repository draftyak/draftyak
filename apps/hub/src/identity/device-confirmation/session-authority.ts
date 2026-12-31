import { AuthzError } from "../../authz/errors.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import {
	createDeviceCapabilities,
	type NativeDeviceCapabilities,
} from "../device-capabilities/index.ts";
import { createDeviceRecovery, type NativeDeviceRecovery } from "../device-recovery/index.ts";
import { RecoveryRows } from "../device-recovery/rows.ts";
import { createDeviceRevocation, type NativeDeviceRevocation } from "../device-revocation/index.ts";
import type { NativePairingWindowsHandle } from "../pairing-windows.ts";
import {
	type AuthorityLifetime,
	createDeviceConfirmation,
	type NativeDeviceConfirmation,
	type PairingCodeSource,
} from "./index.ts";

/** Decisions about devices after bootstrap, bound to one original open session. */
export interface NativeDeviceAuthority {
	readonly confirmation: NativeDeviceConfirmation;
	readonly revocation: NativeDeviceRevocation;
	readonly capabilities: NativeDeviceCapabilities;
	readonly recovery: NativeDeviceRecovery;
}

/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeDeviceAuthorityHandle {
	get(): NativeDeviceAuthority;
	beginClose(): void;
	close(): Promise<void>;
}

export interface NativeDeviceAuthorityParts {
	/** Returns the original session while it is open and refuses afterwards. */
	readonly admitted: () => HubSession;
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	readonly codeOf: PairingCodeSource;
	/** The authenticated recovery file; the caller erases the bytes. */
	readonly capsule: () => Promise<Buffer>;
	/** Holds the session's one pairing window, for whoever opens it. */
	readonly windows: () => NativePairingWindowsHandle;
}

export function createNativeDeviceAuthorityHandle(
	parts: NativeDeviceAuthorityParts,
): NativeDeviceAuthorityHandle {
	const pending = new Set<Promise<unknown>>();
	const stopping = new AbortController();
	let phase: "open" | "closing" | "closed" = "open";
	let facade: NativeDeviceAuthority | undefined;
	let closing: Promise<void> | undefined;
	const lifetime: AuthorityLifetime = Object.freeze({
		closing: stopping.signal,
		active(): HubSession {
			if (phase === "open")
				try {
					return parts.admitted();
				} catch {
					/* The one refusal below carries no cause. */
				}
			throw new AuthzError("UNAVAILABLE");
		},
		track<T>(work: () => Promise<T>): Promise<T> {
			const running = (async (): Promise<T> => {
				lifetime.active();
				return work();
			})();
			const settled = running.then(
				() => void pending.delete(settled),
				() => void pending.delete(settled),
			);
			pending.add(settled);
			return running;
		},
	});
	const get = (): NativeDeviceAuthority => {
		const { store, audit } = lifetime.active();
		if (facade) return facade;
		const { masterKey, clock, codeOf, capsule, windows } = parts;
		const rows = new RecoveryRows(store, audit, masterKey);
		const recovery = createDeviceRecovery(lifetime, {
			store,
			clock,
			rows,
			capsule,
			codeOf,
			windows,
			revokeAfter: (first, device) => revocation.revokeAfter(first, device),
		});
		const revocation = createDeviceRevocation(lifetime, { store, masterKey, clock, recovery });
		facade = Object.freeze({
			confirmation: createDeviceConfirmation(lifetime, { store, clock, codeOf }),
			revocation: revocation.facade,
			capabilities: createDeviceCapabilities(lifetime, { store, masterKey, clock }),
			recovery: recovery.facade,
		});
		return facade;
	};
	const beginClose = (): void => {
		if (phase === "open") phase = "closing";
		stopping.abort();
	};
	const close = (): Promise<void> => {
		beginClose();
		closing ??= Promise.allSettled([...pending]).then(() => {
			phase = "closed";
		});
		return closing;
	};
	return Object.freeze({ get, beginClose, close });
}

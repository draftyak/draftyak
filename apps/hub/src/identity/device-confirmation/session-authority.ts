import { AuthzError } from "../../authz/errors.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { createDeviceRevocation, type NativeDeviceRevocation } from "../device-revocation/index.ts";
import type { NativeAccountApprovalsHandle } from "../native-account-approvals.ts";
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
	/** Holds the session's one challenge service; a second one would retire the first. */
	readonly approvals: () => NativeAccountApprovalsHandle;
	readonly codeOf: PairingCodeSource;
}

export function createNativeDeviceAuthorityHandle(
	parts: NativeDeviceAuthorityParts,
): NativeDeviceAuthorityHandle {
	const pending = new Set<Promise<unknown>>();
	let phase: "open" | "closing" | "closed" = "open";
	let facade: NativeDeviceAuthority | undefined;
	let closing: Promise<void> | undefined;
	const lifetime: AuthorityLifetime = Object.freeze({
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
		const { store } = lifetime.active();
		const { masterKey, clock, approvals, codeOf } = parts;
		facade ??= Object.freeze({
			confirmation: createDeviceConfirmation(lifetime, {
				store,
				clock,
				challenges: () => approvals().challenges(),
				codeOf,
			}),
			revocation: createDeviceRevocation(lifetime, {
				store,
				masterKey,
				clock,
			}),
		});
		return facade;
	};
	const beginClose = (): void => {
		if (phase === "open") phase = "closing";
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

import { isProxy } from "node:util/types";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import type {
	SiwcNotice,
	SiwcSignInPath,
	SiwcState,
} from "../../../packages/protocol-siwc/src/siwc-state.ts";
import type { HubStore } from "../../hub/src/index.ts";
import { SIWC_API_HOST, SIWC_ISSUER_HOST } from "./auth-host.ts";
import type { SiwcInstances } from "./instance-gate.ts";
import { readSiwcRegistration, type SiwcRegistration } from "./registration.ts";

// What the app and the web may show of an instance's sign-in, from the siwc namespace. It only
// reads: nothing is written, sent, logged or audited, and no credential is opened.

/**
 * Who asks, as the route admitted them: the owner's cookie session, or a confirmed device with
 * `read`. An agent token has no form here, so it is refused.
 */
export type SiwcStateCaller =
	| { readonly kind: "session" }
	| {
			readonly kind: "device";
			readonly admin: boolean;
			/** The sidecar's own app: the device that bootstrapped over loopback. */
			readonly ownApp: boolean;
	  };

export interface SiwcStateAsk {
	readonly instance: string;
	readonly caller: SiwcStateCaller;
	readonly mode: HubMode;
	/** Whether the sign-in by transfer (M7.S4) is registered. */
	readonly transfer: boolean;
}

export type SiwcStateErrorCode = "FORBIDDEN" | "NOT_FOUND" | "UNAVAILABLE";

/** A refused read by its route's code, with no detail. */
export class SiwcStateError extends Error {
	override name = "SiwcStateError";
	readonly code: SiwcStateErrorCode;
	constructor(code: SiwcStateErrorCode) {
		super(code);
		this.code = code;
	}
}

type Members = Readonly<Record<string, unknown>>;
interface Asker {
	readonly admin: boolean;
	readonly ownApp: boolean;
}

const HOSTS: readonly string[] = Object.freeze([SIWC_ISSUER_HOST, SIWC_API_HOST]);
const NO_HOSTS: readonly string[] = Object.freeze([]);
const NOTICES: Readonly<Record<NonNullable<SiwcRegistration["notice"]>, SiwcNotice>> =
	Object.freeze({
		"revoke-unconfirmed": Object.freeze({ kind: "revoke-unconfirmed" }),
		restored: Object.freeze({ kind: "restored" }),
		// The row doesn't tell whether a sign-in finished, so the owner hears that one may have.
		"transfer-expired": Object.freeze({ kind: "transfer-expired", signInMayHaveFinished: true }),
	});

// A plain object's own data members, exactly `names`; undefined for anything else.
function exact(value: unknown, names: readonly string[]): Members | undefined {
	if (typeof value !== "object" || value === null || isProxy(value)) return undefined;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return undefined;
	if (Reflect.ownKeys(value).length !== names.length) return undefined;
	const read: Record<string, unknown> = {};
	for (const name of names) {
		const descriptor = Object.getOwnPropertyDescriptor(value, name);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		read[name] = descriptor.value;
	}
	return read;
}

function askerOf(caller: unknown): Asker | undefined {
	if (exact(caller, ["kind"])?.kind === "session") return { admin: false, ownApp: false };
	const { kind, admin, ownApp } = exact(caller, ["kind", "admin", "ownApp"]) ?? {};
	if (kind !== "device" || typeof admin !== "boolean" || typeof ownApp !== "boolean")
		return undefined;
	return { admin, ownApp };
}

// As M7.S2b picks a sign-in's flow, plus the line for a device it refuses.
function pathOf({ admin, ownApp }: Asker, mode: HubMode, transfer: boolean): SiwcSignInPath | null {
	if (!admin) return null;
	if (mode === "sidecar") return ownApp ? "hub" : "hub-app";
	return transfer ? "transfer" : "cli";
}

function stateOf(row: SiwcRegistration | undefined, path: SiwcSignInPath | null): SiwcState {
	if (row === undefined)
		return Object.freeze({ signIn: "none", planUsage: "off", account: null, notice: null, path });
	const { signIn, planUsage, account } = row;
	const notice = row.notice === null ? null : NOTICES[row.notice];
	return Object.freeze({ signIn, planUsage, account, notice, path });
}

/**
 * One instance's sign-in for the caller that asks. FORBIDDEN for any other caller, NOT_FOUND
 * unless the instance signs in with ChatGPT, UNAVAILABLE when it can't be read. Call it outside
 * the store's callbacks: the hub's lookup may read the store, and then this reads it once.
 */
export function readSiwcState(
	store: Pick<HubStore, "read">,
	instances: SiwcInstances,
	ask: SiwcStateAsk,
): SiwcState {
	const { instance, caller, mode, transfer } =
		exact(ask, ["instance", "caller", "mode", "transfer"]) ?? {};
	const asker = askerOf(caller);
	if (asker === undefined) throw new SiwcStateError("FORBIDDEN");
	if ((mode !== "sidecar" && mode !== "service") || typeof transfer !== "boolean")
		throw new SiwcStateError("UNAVAILABLE");
	const path = pathOf(asker, mode, transfer);
	try {
		if (typeof instance === "string" && instances.describe(instance) !== undefined)
			return store.read((db) => stateOf(readSiwcRegistration(db, instance), path));
	} catch {
		throw new SiwcStateError("UNAVAILABLE");
	}
	throw new SiwcStateError("NOT_FOUND");
}

/**
 * The hub's instance-hosts provider for this kind: the issuer's host for sign-in, refresh and
 * revoke, and the API's for drafting. The hub asks every provider about every instance, so any
 * instance but a sign-in one has none here.
 */
export function siwcHostsFor(instances: SiwcInstances): (instance: string) => readonly string[] {
	return Object.freeze((instance: string) =>
		instances.describe(instance) === undefined ? NO_HOSTS : HOSTS,
	);
}

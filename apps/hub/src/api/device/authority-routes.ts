import {
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type DeviceApiRoute,
	DeviceRevocation,
	DeviceRevocationRequest,
	RecoveryCancelled,
	RecoveryCancelRequest,
	RecoveryStatus,
} from "@draftyak/protocol/device-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { NativeDeviceAuthority } from "../../identity/device-confirmation/session-authority.ts";

/** What a paired device may ask about the hub's devices and about a recovery. */
export type AuthorityDeviceRequest =
	| { readonly route: "device-revocation"; readonly body: DeviceRevocationRequest }
	| { readonly route: "recovery-status" }
	| { readonly route: "recovery-cancel" };
export type AuthorityDeviceRoute = AuthorityDeviceRequest["route"];
export type AuthorityDeviceResult = DeviceRevocation | RecoveryStatus | RecoveryCancelled;

interface Contract<T> {
	safeParse(value: unknown): { readonly success: boolean; readonly data?: T | undefined };
}
const RESULTS: Readonly<Record<AuthorityDeviceRoute, Contract<AuthorityDeviceResult>>> =
	Object.freeze({
		"device-revocation": DeviceRevocation,
		"recovery-status": RecoveryStatus,
		"recovery-cancel": RecoveryCancelled,
	});
const CATALOGUE: ReadonlyMap<string, DeviceApiRoute> = new Map(
	DEVICE_API_ROUTES.filter(({ id }) => Object.hasOwn(RESULTS, id)).map((route) => [
		route.id,
		route,
	]),
);
const PATHS: ReadonlyMap<string, AuthorityDeviceRoute> = new Map(
	[...CATALOGUE.values()].map(({ id, path }) => [path, id as AuthorityDeviceRoute]),
);

export const isAuthorityDeviceRoute = (route: string): route is AuthorityDeviceRoute =>
	CATALOGUE.has(route);
export const isAuthorityDeviceRequest = (request: {
	readonly route: string;
}): request is AuthorityDeviceRequest => isAuthorityDeviceRoute(request.route);

export function matchAuthorityDeviceRoute(target: string): AuthorityDeviceRoute | undefined {
	return PATHS.get(target);
}
export function authorityDeviceRouteMethod(route: AuthorityDeviceRoute): string | undefined {
	return CATALOGUE.get(route)?.method;
}
export function authorityDeviceRequestBytes(route: AuthorityDeviceRoute): number {
	return CATALOGUE.get(route)?.requestBytes ?? 0;
}

function parsed(bytes: Uint8Array): unknown {
	try {
		return parseStrict(bytes);
	} catch {
		return undefined;
	}
}

/**
 * The request as its contract reads it; undefined for anything else. The bytes can hold a PIN, so
 * they are overwritten either way.
 */
export function readAuthorityDeviceRequest(
	route: AuthorityDeviceRoute,
	bytes: Uint8Array,
): AuthorityDeviceRequest | undefined {
	try {
		if (route === "recovery-status")
			return bytes.byteLength === 0 ? Object.freeze({ route }) : undefined;
		const value = parsed(bytes);
		if (route === "recovery-cancel")
			return RecoveryCancelRequest.safeParse(value).success ? Object.freeze({ route }) : undefined;
		const body = DeviceRevocationRequest.safeParse(value).data;
		return body && Object.freeze({ route, body: Object.freeze(body) });
	} finally {
		bytes.fill(0);
	}
}

/** The answer's bytes, only in its contract's shape. */
export function encodeAuthorityDeviceResult(
	route: AuthorityDeviceRoute,
	result: unknown,
): Buffer | undefined {
	const answer = RESULTS[route].safeParse(result).data;
	if (!answer) return undefined;
	const bytes = Buffer.from(canonicalize(answer), "utf8");
	return checkRouteResponseBytes(route, bytes) ? bytes : undefined;
}

/**
 * Undefined when the hub has no such device. `recheck` ends the connections of a device that lost
 * its rights; the one that asked still gets its answer.
 */
export async function dispatchAuthorityDeviceRequest(
	authority: NativeDeviceAuthority,
	peer: NativeDevicePeer,
	request: AuthorityDeviceRequest,
	recheck: () => void,
): Promise<AuthorityDeviceResult | undefined> {
	const { recovery } = authority;
	if (request.route === "recovery-status") return { recovery: recovery.status(peer) ?? null };
	if (request.route === "recovery-cancel") return { cancelled: recovery.cancel(peer) };
	try {
		const result = await authority.revocation.revoke(peer, request.body);
		recheck();
		return result;
	} catch (error) {
		// The caller has checked the asking device, so this is about the one it named.
		if (error instanceof AuthzError && error.code === "DEVICE_UNKNOWN") return undefined;
		throw error;
	}
}

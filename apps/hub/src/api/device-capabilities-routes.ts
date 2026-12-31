import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { plainRecord } from "../authz/decide.ts";
import { AuthzError, deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { type HubSession, nativeDeviceAuthority } from "../lifecycle/session.ts";
import {
	DEVICE_CAPABILITIES_MAX_BYTES,
	DEVICE_CAPABILITIES_PATH,
	DEVICE_CAPABILITIES_REQUEST_BYTES,
	deviceOfCapabilities,
} from "./device-capabilities-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeDeviceCapabilitiesRouteDescriptor {
	readonly operationId: "narrowDeviceCapabilities";
	readonly method: "PUT";
	readonly path: typeof DEVICE_CAPABILITIES_PATH;
	readonly request: Readonly<{ schemaRef: "draftyak.native.KeptCapabilities"; maxBytes: number }>;
	readonly response: Readonly<{ schemaRef: "draftyak.native.NarrowedDevice"; maxBytes: number }>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "admin" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const notFound = Object.freeze({ status: 404, code: "NOT_FOUND" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

/**
 * Only takes rights, and only from a device that can't approve, so it needs no PIN. Giving one takes
 * a signed approval.
 */
export const NATIVE_DEVICE_CAPABILITIES_ROUTE_DESCRIPTOR: NativeDeviceCapabilitiesRouteDescriptor =
	Object.freeze({
		operationId: "narrowDeviceCapabilities",
		method: "PUT",
		path: DEVICE_CAPABILITIES_PATH,
		request: Object.freeze({
			schemaRef: "draftyak.native.KeptCapabilities",
			maxBytes: DEVICE_CAPABILITIES_REQUEST_BYTES,
		}),
		response: Object.freeze({
			schemaRef: "draftyak.native.NarrowedDevice",
			maxBytes: DEVICE_CAPABILITIES_MAX_BYTES,
		}),
		errors: Object.freeze([invalid, forbidden, notFound, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability: "admin" }),
	});

const encoder = new TextEncoder();
const answer = (status: NativeApiResponse["status"], value: object): NativeApiResponse =>
	Object.freeze({ status, body: encoder.encode(canonicalize(value)) });
const refusal = ({
	status,
	code,
}: NativeDeviceCapabilitiesRouteDescriptor["errors"][number]): NativeApiResponse =>
	answer(status, { code });

function kept(body: Uint8Array | undefined): unknown {
	try {
		return body && plainRecord(parseStrict(body), ["capabilities"])?.capabilities;
	} catch {
		return undefined;
	}
}

/** Undefined for a path that isn't this one. */
export function dispatchNativeDeviceCapabilities(
	session: HubSession,
	peer: NativeDevicePeer,
	method: string,
	path: string,
	body: Uint8Array | undefined,
): NativeApiResponse | undefined {
	const device = deviceOfCapabilities(path);
	if (device === undefined) return undefined;
	const capabilities = method === "PUT" ? kept(body) : undefined;
	if (capabilities === undefined || !Ulid.safeParse(device).success) return refusal(invalid);
	try {
		const { capabilities: rights } = nativeDeviceAuthority(session);
		return answer(200, rights.narrow(peer, { device, capabilities }));
	} catch (error) {
		// The caller has checked the asking device, so this is about the one it named.
		if (error instanceof AuthzError && error.code === "DEVICE_UNKNOWN") return refusal(notFound);
		const code = deviceApiError(error);
		if (code === "INVALID_REQUEST") return refusal(invalid);
		return refusal(code === "FORBIDDEN" ? forbidden : unavailable);
	}
}

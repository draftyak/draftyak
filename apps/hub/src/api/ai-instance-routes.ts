import { canonicalize } from "@draftyak/protocol/jcs";
import type { AiInstanceReads } from "../ai/instances/store.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import type { HubSession } from "../lifecycle/session.ts";
import {
	AI_INSTANCES_MAX_BYTES,
	AI_INSTANCES_PATH,
	isAiInstancesPath,
} from "./ai-instance-paths.ts";
import { createAiInstanceList } from "./ai-instances.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeAiInstanceApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}
export interface NativeAiInstanceApiRouteDescriptor {
	readonly operationId: "listAiInstances";
	readonly method: "GET";
	readonly path: typeof AI_INSTANCES_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{ schemaRef: "draftyak.native.AiInstanceList"; maxBytes: number }>;
	readonly errors: ReadonlyArray<Readonly<{ status: 400 | 403 | 503; code: NativeApiErrorCode }>>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

export const NATIVE_AI_INSTANCE_API_ROUTE_DESCRIPTORS: readonly NativeAiInstanceApiRouteDescriptor[] =
	Object.freeze([
		Object.freeze({
			operationId: "listAiInstances",
			method: "GET",
			path: AI_INSTANCES_PATH,
			request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
			response: Object.freeze({
				schemaRef: "draftyak.native.AiInstanceList",
				maxBytes: AI_INSTANCES_MAX_BYTES,
			}),
			errors: Object.freeze([invalid, forbidden, unavailable]),
			security: Object.freeze({ nativeOnly: true, capability: "read" }),
		}),
	]);

const encoder = new TextEncoder();
function errorResponse({
	status,
	code,
}: NativeAiInstanceApiRouteDescriptor["errors"][number]): NativeApiResponse {
	return Object.freeze({ status, body: encoder.encode(`{"code":"${code}"}`) });
}

/** The owner's AI instances, on the caller's own session. */
export function createNativeAiInstanceApiRoutes(
	session: HubSession,
	instances?: Pick<AiInstanceReads, "list">,
): NativeAiInstanceApiRoutes {
	const list = instances && createAiInstanceList(session, instances);
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (typeof method !== "string" || typeof path !== "string") return errorResponse(invalid);
			if (!isAiInstancesPath(path)) return undefined;
			if (method !== "GET" || path !== AI_INSTANCES_PATH || body !== undefined)
				return errorResponse(invalid);
			if (list === undefined) return errorResponse(unavailable);
			try {
				const bytes = encoder.encode(canonicalize(list.get(peer)));
				return bytes.byteLength > AI_INSTANCES_MAX_BYTES
					? errorResponse(unavailable)
					: Object.freeze({ status: 200, body: bytes });
			} catch (error) {
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? forbidden : unavailable);
			}
		},
	});
}

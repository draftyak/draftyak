import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { type HubSession, nativeApprovals } from "../lifecycle/session.ts";
import { stopNativeAutoDraft, withdrawNativeProvider } from "../policy/operations.ts";
import {
	AUTO_DRAFT_STOP_PATH,
	POLICY_BASE,
	POLICY_MAX_BYTES,
	PROVIDER_WITHDRAW_PATH,
	takenBack,
} from "./policy-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativePolicyApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}
export interface NativePolicyApiRouteDescriptor {
	readonly operationId: "withdrawProvider" | "stopAutoDraft";
	readonly method: "POST";
	readonly path: typeof PROVIDER_WITHDRAW_PATH | typeof AUTO_DRAFT_STOP_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{ schemaRef: "draftyak.native.PolicyTightening"; maxBytes: number }>;
	readonly errors: ReadonlyArray<Readonly<{ status: 400 | 403 | 503; code: NativeApiErrorCode }>>;
	readonly security: Readonly<{ nativeOnly: true; capability: "admin" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

function descriptor(
	operationId: NativePolicyApiRouteDescriptor["operationId"],
	path: NativePolicyApiRouteDescriptor["path"],
): NativePolicyApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method: "POST",
		path,
		request: Object.freeze({ schemaRef: null, maxBytes: 0 } as const),
		response: Object.freeze({
			schemaRef: "draftyak.native.PolicyTightening",
			maxBytes: POLICY_MAX_BYTES,
		}),
		errors: Object.freeze([invalid, forbidden, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability: "admin" }),
	});
}
/** Only what makes the policy stricter: it needs no PIN. Allowing more takes a signed approval. */
export const NATIVE_POLICY_API_ROUTE_DESCRIPTORS: readonly NativePolicyApiRouteDescriptor[] =
	Object.freeze([
		descriptor("withdrawProvider", PROVIDER_WITHDRAW_PATH),
		descriptor("stopAutoDraft", AUTO_DRAFT_STOP_PATH),
	]);

const encoder = new TextEncoder();
const answer = (status: NativeApiResponse["status"], value: object): NativeApiResponse =>
	Object.freeze({ status, body: encoder.encode(canonicalize(value)) });
const refusal = ({ status, code }: NativePolicyApiRouteDescriptor["errors"][number]) =>
	answer(status, { code });

export function createNativePolicyApiRoutes(session: HubSession): NativePolicyApiRoutes {
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (!path.startsWith(POLICY_BASE)) return undefined;
			const taken = body === undefined ? takenBack(method, path) : undefined;
			if (!taken || Object.values(taken).some((id) => !Ulid.safeParse(id).success))
				return refusal(invalid);
			const { accountId, instanceId } = taken;
			try {
				const { policy } = nativeApprovals(session).get();
				return answer(
					200,
					instanceId === undefined
						? stopNativeAutoDraft(policy, peer, accountId)
						: withdrawNativeProvider(policy, peer, accountId, instanceId),
				);
			} catch (error) {
				return refusal(deviceApiError(error) === "FORBIDDEN" ? forbidden : unavailable);
			}
		},
	});
}

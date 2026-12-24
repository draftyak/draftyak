import { types } from "node:util";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { peerOf } from "../authz/decide.ts";
import { AuthzError, deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { captureDraftData } from "../drafts/revisions.ts";
import { isThenable } from "../extensions/values.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import type { HubStateAsk, HubStateCaller } from "../kernel/composition.ts";
import { assertHubSessionAdmission, type HubSession } from "../lifecycle/session.ts";
import type { HubSessionComposition } from "../lifecycle/session-composition.ts";
import { HubStore, type SqlReader } from "../store/store.ts";
import {
	AI_INSTANCE_STATE_MAX_BYTES,
	AI_INSTANCE_STATE_PATH,
	stateInstanceId,
} from "./instance-state-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeInstanceStateApiRoute {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}
export interface NativeInstanceStateApiRouteDescriptor {
	readonly operationId: "getAiInstanceState";
	readonly method: "GET";
	readonly path: typeof AI_INSTANCE_STATE_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{
		schemaRef: "draftyak.native.AiInstanceState";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" }>;
}

const STATUS = Object.freeze({
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
} as const);
export const NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR: NativeInstanceStateApiRouteDescriptor =
	Object.freeze({
		operationId: "getAiInstanceState",
		method: "GET",
		path: AI_INSTANCE_STATE_PATH,
		request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
		response: Object.freeze({
			schemaRef: "draftyak.native.AiInstanceState",
			maxBytes: AI_INSTANCE_STATE_MAX_BYTES,
		}),
		errors: Object.freeze([
			Object.freeze({ status: 400, code: "INVALID_REQUEST" }),
			Object.freeze({ status: 403, code: "FORBIDDEN" }),
			Object.freeze({ status: 404, code: "NOT_FOUND" }),
			Object.freeze({ status: 503, code: "UNAVAILABLE" }),
		]),
		security: Object.freeze({ nativeOnly: true, capability: "read" }),
	});

type DeviceCaller = Extract<HubStateCaller, { kind: "device" }>;

const read = HubStore.prototype.read;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertCurrent = Authorizer.prototype.assertCurrentGrant;
const deviceFacts = DeviceRegistry.prototype.facts;
const encoder = new TextEncoder();

function errorResponse(code: NativeApiErrorCode): NativeApiResponse {
	return Object.freeze({ status: STATUS[code], body: encoder.encode(`{"code":"${code}"}`) });
}

/** The module refuses with an error that names its code; anything else it throws says nothing. */
function refusal(error: unknown): NativeApiErrorCode {
	const code = types.isNativeError(error)
		? Object.getOwnPropertyDescriptor(error, "code")?.value
		: undefined;
	return code === "FORBIDDEN" || code === "NOT_FOUND" ? code : "UNAVAILABLE";
}

/** Runs the module, so never call it in a store callback. Copying its answer runs no more of it. */
function stateResponse(composition: HubSessionComposition, ask: HubStateAsk): NativeApiResponse {
	try {
		const state: unknown = composition.readState(ask);
		if (isThenable(state) || typeof state !== "object" || state === null || Array.isArray(state))
			return errorResponse("UNAVAILABLE");
		const body = encoder.encode(canonicalize(captureDraftData(state)));
		return body.byteLength > AI_INSTANCE_STATE_MAX_BYTES
			? errorResponse("UNAVAILABLE")
			: Object.freeze({ status: 200, body });
	} catch (error) {
		return errorResponse(refusal(error));
	}
}

/** What the session's module shows a device of one AI instance. Without a module there is none. */
export function createNativeInstanceStateApiRoute(
	session: HubSession,
	mode?: HubMode,
): NativeInstanceStateApiRoute {
	assertHubSessionAdmission(session);
	const { store, devices, composition } = session;
	const authorizer = new Authorizer(devices);
	const live = (): void => {
		assertHubSessionAdmission(session);
		assertAuthorizerStore(authorizer, store);
	};
	live();
	/** The device's rights and record as they are now; a device that may not read throws. */
	const callerNow = (peer: NativeDevicePeer): DeviceCaller => {
		live();
		const caller = (read<DeviceCaller>).call(store, (db: SqlReader) => {
			live();
			const grant = requirePeer.call(authorizer, db, peer, "read");
			const facts = deviceFacts.call(devices, db, grant.deviceId);
			if (facts === undefined) throw new AuthzError("UNAVAILABLE");
			assertCurrent.call(authorizer, db, grant);
			live();
			// A confirmed device of this epoch's sidecar window can only be the one that bootstrapped it.
			return Object.freeze({
				kind: "device",
				admin: grant.capabilities.includes("admin"),
				ownApp: peerOf(facts, facts).sidecarClaim,
			});
		});
		live();
		return caller;
	};
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			const instance = stateInstanceId(path);
			if (instance === undefined) return undefined;
			if (method !== "GET" || body !== undefined || !Ulid.safeParse(instance).success)
				return errorResponse("INVALID_REQUEST");
			try {
				const caller = callerNow(peer);
				if (composition === undefined) return errorResponse("NOT_FOUND");
				if (mode === undefined) return errorResponse("UNAVAILABLE");
				const answer = stateResponse(composition, Object.freeze({ instance, caller, mode }));
				// The module answered for these rights: they have to hold when its answer leaves.
				const now = callerNow(peer);
				return now.admin === caller.admin && now.ownApp === caller.ownApp
					? answer
					: errorResponse("UNAVAILABLE");
			} catch (error) {
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE");
			}
		},
	});
}

import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { DraftingService } from "../ai/drafting-service.ts";
import type { AiInstanceAdmin } from "../ai/instances/admin.ts";
import type { AiInstanceReads } from "../ai/instances/store.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import {
	dispatchGmailFlow,
	GMAIL_FLOW_API_ROUTE_DESCRIPTORS,
	type GmailFlowApiRouteDescriptor,
} from "../channels/gmail/connection/flow-routes.ts";
import { type HubSession, nativeGmailSignIn } from "../lifecycle/session.ts";
import {
	createNativeAccountProviderApiRoutes,
	NATIVE_ACCOUNT_PROVIDER_API_ROUTE_DESCRIPTORS,
	type NativeAccountProviderApiRouteDescriptor,
} from "./account-provider-routes.ts";
import {
	createNativeAccountApiRoutes,
	NATIVE_ACCOUNT_API_ROUTE_DESCRIPTORS,
	type NativeAccountApiRouteDescriptor,
} from "./account-routes.ts";
import {
	createNativeAiInstanceChangeApiRoutes,
	NATIVE_AI_INSTANCE_CHANGE_API_ROUTE_DESCRIPTORS,
	type NativeAiInstanceChangeApiRouteDescriptor,
} from "./ai-instance-change-routes.ts";
import {
	createNativeAiInstanceApiRoutes,
	NATIVE_AI_INSTANCE_API_ROUTE_DESCRIPTORS,
	type NativeAiInstanceApiRouteDescriptor,
} from "./ai-instance-routes.ts";
import type { NativeOutboxFooterPolicy } from "./device/outbox-context.ts";
import {
	dispatchNativeDeviceCapabilities,
	NATIVE_DEVICE_CAPABILITIES_ROUTE_DESCRIPTOR,
	type NativeDeviceCapabilitiesRouteDescriptor,
} from "./device-capabilities-routes.ts";
import {
	NATIVE_DRAFT_API_ROUTE_DESCRIPTORS,
	type NativeDraftApiRouteDescriptor,
} from "./draft-openapi.ts";
import { createNativeDraftApiRoutes } from "./draft-routes.ts";
import {
	NATIVE_DRAFT_RUN_API_ROUTE_DESCRIPTORS,
	type NativeDraftRunApiRouteDescriptor,
} from "./draft-run-openapi.ts";
import { isDraftRunPath } from "./draft-run-paths.ts";
import { createNativeDraftRunApiRoutes, type NativeDraftRunApiRoutes } from "./draft-run-routes.ts";
import {
	createNativeInstanceStateApiRoute,
	NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR,
	type NativeInstanceStateApiRouteDescriptor,
} from "./instance-state.ts";
import {
	createNativeListApiRoutes,
	NATIVE_LIST_API_ROUTE_DESCRIPTORS,
	type NativeListApiRouteDescriptor,
} from "./list-routes.ts";
import {
	createNativeMailApiRoutes,
	NATIVE_MAIL_API_ROUTE_DESCRIPTORS,
	type NativeMailApiRouteDescriptor,
} from "./mail-routes.ts";
import { createNativeOutboxApiRoutes } from "./outbox-routes.ts";
import {
	createNativePolicyApiRoutes,
	NATIVE_POLICY_API_ROUTE_DESCRIPTORS,
	type NativePolicyApiRouteDescriptor,
} from "./policy-routes.ts";
import type { NativeSchedulingSources } from "./scheduling-outbox.ts";
import {
	createNativeSchedulingApiRoutes,
	NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS,
	type NativeSchedulingApiRouteDescriptor,
} from "./scheduling-routes.ts";
import {
	createOwnerSettings,
	OWNER_SETTINGS_MAX_BYTES,
	OwnerSettingsError,
	type OwnerSettingsHandle,
	type OwnerSettingsValue,
} from "./settings.ts";

export type NativeApiErrorCode = "INVALID_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "UNAVAILABLE";
export interface NativeApiResponse {
	readonly status: 200 | 400 | 403 | 404 | 503;
	readonly body: Uint8Array;
}
export interface NativeApiRouter {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse;
	/** The requests whose answer has to be waited for. Undefined for any other: `dispatch` has it. */
	dispatchLater(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): Promise<NativeApiResponse> | undefined;
	/** The routes whose answer can wait for a provider; `dispatch` refuses their paths. */
	readonly draftRuns: NativeDraftRunApiRoutes;
}

const SETTINGS_SCHEMA = "draftyak.entities.OwnerSettings";
interface SettingsApiRouteDescriptor {
	readonly operationId: "getOwnerSettings" | "putOwnerSettings";
	readonly method: "GET" | "PUT";
	readonly path: "/api/v1/settings";
	readonly request: Readonly<{
		schemaRef: typeof SETTINGS_SCHEMA | null;
		maxBytes: number;
	}>;
	readonly response: Readonly<{
		schemaRef: typeof SETTINGS_SCHEMA;
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<
		Readonly<{
			status: 400 | 403 | 404 | 503;
			code: NativeApiErrorCode;
		}>
	>;
	readonly security: Readonly<{
		nativeOnly: true;
		capability: "read" | "admin";
	}>;
}
export type NativeApiRouteDescriptor =
	| SettingsApiRouteDescriptor
	| NativeListApiRouteDescriptor
	| NativeMailApiRouteDescriptor
	| NativeAccountApiRouteDescriptor
	| NativeSchedulingApiRouteDescriptor
	| NativeAiInstanceApiRouteDescriptor
	| NativeAiInstanceChangeApiRouteDescriptor
	| NativeInstanceStateApiRouteDescriptor
	| NativeAccountProviderApiRouteDescriptor
	| GmailFlowApiRouteDescriptor
	| NativeDraftApiRouteDescriptor
	| NativePolicyApiRouteDescriptor
	| NativeDraftRunApiRouteDescriptor
	| NativeDeviceCapabilitiesRouteDescriptor;

const encoder = new TextEncoder();
const ERROR_STATUS = Object.freeze({
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
} as const);
const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const notFound = Object.freeze({ status: 404, code: "NOT_FOUND" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

function errorResponse(code: NativeApiErrorCode): NativeApiResponse {
	return Object.freeze({
		status: ERROR_STATUS[code],
		body: encoder.encode(`{"code":"${code}"}`),
	});
}
function settingsResponse(value: OwnerSettingsValue): NativeApiResponse {
	const body = encoder.encode(canonicalize(value));
	if (body.byteLength > OWNER_SETTINGS_MAX_BYTES) throw new OwnerSettingsError("UNAVAILABLE");
	return Object.freeze({ status: 200, body });
}

interface Route extends SettingsApiRouteDescriptor {
	handle(
		settings: OwnerSettingsHandle,
		peer: NativeDevicePeer,
		body: Uint8Array | undefined,
	): NativeApiResponse;
}
const ROUTES: readonly Route[] = Object.freeze([
	Object.freeze({
		operationId: "getOwnerSettings",
		method: "GET",
		path: "/api/v1/settings",
		request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
		response: Object.freeze({ schemaRef: SETTINGS_SCHEMA, maxBytes: OWNER_SETTINGS_MAX_BYTES }),
		errors: Object.freeze([invalid, forbidden, notFound, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability: "read" }),
		handle(settings: OwnerSettingsHandle, peer: NativeDevicePeer, body: Uint8Array | undefined) {
			if (body !== undefined) return errorResponse("INVALID_REQUEST");
			const value = settings.get(peer);
			return value === undefined ? errorResponse("NOT_FOUND") : settingsResponse(value);
		},
	}),
	Object.freeze({
		operationId: "putOwnerSettings",
		method: "PUT",
		path: "/api/v1/settings",
		request: Object.freeze({ schemaRef: SETTINGS_SCHEMA, maxBytes: OWNER_SETTINGS_MAX_BYTES }),
		response: Object.freeze({ schemaRef: SETTINGS_SCHEMA, maxBytes: OWNER_SETTINGS_MAX_BYTES }),
		errors: Object.freeze([invalid, forbidden, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability: "admin" }),
		handle(settings: OwnerSettingsHandle, peer: NativeDevicePeer, body: Uint8Array | undefined) {
			if (body === undefined) return errorResponse("INVALID_REQUEST");
			return settingsResponse(settings.put(peer, body));
		},
	}),
]);

/** Metadata describes these handlers; the bound service enforces live device rights. */
export const NATIVE_API_ROUTE_DESCRIPTORS: readonly NativeApiRouteDescriptor[] = Object.freeze([
	...ROUTES.map((route) =>
		Object.freeze({
			operationId: route.operationId,
			method: route.method,
			path: route.path,
			request: route.request,
			response: route.response,
			errors: route.errors,
			security: route.security,
		}),
	),
	...NATIVE_LIST_API_ROUTE_DESCRIPTORS,
	...NATIVE_MAIL_API_ROUTE_DESCRIPTORS,
	...NATIVE_ACCOUNT_API_ROUTE_DESCRIPTORS,
	...NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS,
	...NATIVE_AI_INSTANCE_API_ROUTE_DESCRIPTORS,
	...NATIVE_AI_INSTANCE_CHANGE_API_ROUTE_DESCRIPTORS,
	NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR,
	...NATIVE_ACCOUNT_PROVIDER_API_ROUTE_DESCRIPTORS,
	...GMAIL_FLOW_API_ROUTE_DESCRIPTORS,
	...NATIVE_DRAFT_API_ROUTE_DESCRIPTORS,
	...NATIVE_POLICY_API_ROUTE_DESCRIPTORS,
	...NATIVE_DRAFT_RUN_API_ROUTE_DESCRIPTORS,
	NATIVE_DEVICE_CAPABILITIES_ROUTE_DESCRIPTOR,
]);

/**
 * Peer identity comes from the native caller, separately from untrusted request data. Without its
 * scheduling sources the router refuses scheduled lists and cancellation as unavailable, without a
 * footer policy every request to send a draft, without the hub's mode what a module shows of an AI
 * instance, without the instances their list and every change to them, and without the drafting
 * service every draft run.
 */
export function createNativeApiRouter(
	session: HubSession,
	scheduling?: NativeSchedulingSources,
	footerPolicy?: NativeOutboxFooterPolicy,
	mode?: HubMode,
	instances?: Pick<AiInstanceReads, "list">,
	admin?: AiInstanceAdmin,
	drafting?: Pick<DraftingService, "ask" | "read" | "stop">,
): NativeApiRouter {
	const settings = createOwnerSettings(session);
	const lists = createNativeListApiRoutes(session);
	const mail = createNativeMailApiRoutes(session);
	const accounts = createNativeAccountApiRoutes(session);
	const schedules = createNativeSchedulingApiRoutes(session, scheduling);
	const providers = createNativeAiInstanceApiRoutes(session, instances);
	const changes = createNativeAiInstanceChangeApiRoutes(admin);
	const instanceState = createNativeInstanceStateApiRoute(session, mode);
	const choices = createNativeAccountProviderApiRoutes(session);
	const drafts = createNativeDraftApiRoutes(session, footerPolicy);
	const outbox = createNativeOutboxApiRoutes(session);
	const policy = createNativePolicyApiRoutes(session);
	return Object.freeze({
		draftRuns: createNativeDraftRunApiRoutes(drafting),
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse {
			if (typeof method !== "string" || typeof path !== "string")
				return errorResponse("INVALID_REQUEST");
			if (isDraftRunPath(path)) return errorResponse("UNAVAILABLE");
			const listResponse = lists.dispatch(peer, method, path, body);
			if (listResponse !== undefined) return listResponse;
			const mailResponse = mail.dispatch(peer, method, path, body);
			if (mailResponse !== undefined) return mailResponse;
			const flowResponse = dispatchGmailFlow(
				() => nativeGmailSignIn(session),
				peer,
				method,
				path,
				body,
			);
			if (flowResponse !== undefined) return flowResponse;
			const accountResponse = accounts.dispatch(peer, method, path, body);
			if (accountResponse !== undefined) return accountResponse;
			const scheduleResponse = schedules.dispatch(peer, method, path, body);
			if (scheduleResponse !== undefined) return scheduleResponse;
			const changeResponse = changes.dispatch(peer, method, path, body);
			if (changeResponse !== undefined) return changeResponse;
			const instanceResponse = providers.dispatch(peer, method, path, body);
			if (instanceResponse !== undefined) return instanceResponse;
			const stateResponse = instanceState.dispatch(peer, method, path, body);
			if (stateResponse !== undefined) return stateResponse;
			const draftResponse =
				drafts.dispatch(peer, method, path, body) ?? outbox.dispatch(peer, method, path, body);
			if (draftResponse !== undefined) return draftResponse;
			const policyResponse = policy.dispatch(peer, method, path, body);
			if (policyResponse !== undefined) return policyResponse;
			const rights = dispatchNativeDeviceCapabilities(session, peer, method, path, body);
			if (rights !== undefined) return rights;
			const route = ROUTES.find((entry) => entry.method === method && entry.path === path);
			if (route === undefined) return errorResponse("NOT_FOUND");
			try {
				return route.handle(settings, peer, body);
			} catch (error) {
				if (error instanceof OwnerSettingsError) {
					if (error.code === "INVALID_REQUEST") return errorResponse("INVALID_REQUEST");
					if (error.code === "FORBIDDEN") return errorResponse("FORBIDDEN");
				}
				return errorResponse("UNAVAILABLE");
			}
		},
		dispatchLater: (...asked: Parameters<NativeApiRouter["dispatchLater"]>) =>
			changes.dispatchLater(...asked) ?? choices.dispatch(...asked),
	});
}

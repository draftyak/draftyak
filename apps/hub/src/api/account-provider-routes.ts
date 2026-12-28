import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import type { AccountProviderResult, AccountRouting } from "../ai/account-provider.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { NativeAdminError } from "../identity/admin-errors.ts";
import { fields } from "../jobs/values.ts";
import { type HubSession, nativeApprovals } from "../lifecycle/session.ts";
import {
	ACCOUNT_PROVIDER_PATH,
	ACCOUNT_PROVIDER_REQUEST_BYTES,
	ACCOUNT_ROUTING_MAX_BYTES,
	ACCOUNT_ROUTING_PATH,
	AI_ACCOUNTS_BASE,
	accountProviderRequest,
	MAX_ACCOUNT_PERMISSIONS,
} from "./account-provider-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeAccountProviderApiRoutes {
	/** Undefined for a path of another route. Each answer waits until the addresses are looked up. */
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): Promise<NativeApiResponse> | undefined;
}
interface Descriptor<Id extends string, Method extends string, Path extends string, In, Out> {
	readonly operationId: Id;
	readonly method: Method;
	readonly path: Path;
	readonly request: Readonly<{ schemaRef: In; maxBytes: number }>;
	readonly response: Readonly<{ schemaRef: Out; maxBytes: number }>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{
		nativeOnly: true;
		capability: Method extends "GET" ? "read" : "admin";
	}>;
}
export type NativeAccountProviderApiRouteDescriptor =
	| Descriptor<
			"getAccountRouting",
			"GET",
			typeof ACCOUNT_ROUTING_PATH,
			null,
			"draftyak.native.AccountRouting"
	  >
	| Descriptor<
			"chooseAccountProvider",
			"PUT",
			typeof ACCOUNT_PROVIDER_PATH,
			"draftyak.native.AccountProviderChoice",
			"draftyak.native.AccountProviderResult"
	  >;

const REFUSALS = Object.freeze({
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
} as const);
const errors: NativeAccountProviderApiRouteDescriptor["errors"] = Object.freeze(
	(Object.keys(REFUSALS) as NativeApiErrorCode[]).map((code) =>
		Object.freeze({ status: REFUSALS[code], code }),
	),
);
export const NATIVE_ACCOUNT_PROVIDER_API_ROUTE_DESCRIPTORS: readonly NativeAccountProviderApiRouteDescriptor[] =
	Object.freeze([
		Object.freeze({
			operationId: "getAccountRouting",
			method: "GET",
			path: ACCOUNT_ROUTING_PATH,
			request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
			response: Object.freeze({
				schemaRef: "draftyak.native.AccountRouting",
				maxBytes: ACCOUNT_ROUTING_MAX_BYTES,
			}),
			errors,
			security: Object.freeze({ nativeOnly: true, capability: "read" }),
		}),
		Object.freeze({
			operationId: "chooseAccountProvider",
			method: "PUT",
			path: ACCOUNT_PROVIDER_PATH,
			request: Object.freeze({
				schemaRef: "draftyak.native.AccountProviderChoice",
				maxBytes: ACCOUNT_PROVIDER_REQUEST_BYTES,
			}),
			response: Object.freeze({
				schemaRef: "draftyak.native.AccountProviderResult",
				maxBytes: ACCOUNT_ROUTING_MAX_BYTES,
			}),
			errors,
			security: Object.freeze({ nativeOnly: true, capability: "admin" }),
		}),
	]);

const encoder = new TextEncoder();
const refusal = (code: NativeApiErrorCode): NativeApiResponse =>
	Object.freeze({ status: REFUSALS[code], body: encoder.encode(canonicalize({ code })) });
function answer(value: AccountRouting | AccountProviderResult): NativeApiResponse {
	const { permissions } = "routing" in value ? value.routing : value;
	const body = encoder.encode(canonicalize(value));
	return permissions.length > MAX_ACCOUNT_PERMISSIONS || body.byteLength > ACCOUNT_ROUTING_MAX_BYTES
		? refusal("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}
/** Undefined unless the body is a choice; the service checks what it names. */
function choiceOf(body: Uint8Array) {
	try {
		const { instanceId, revision } = fields(parseStrict(body), ["instanceId", "revision"]);
		return { instanceId: instanceId as string | null, revision: revision as number };
	} catch {
		return undefined;
	}
}

/** Which provider an account uses, on the caller's own session. */
export function createNativeAccountProviderApiRoutes(
	session: HubSession,
): NativeAccountProviderApiRoutes {
	async function respond(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): Promise<NativeApiResponse> {
		const asked = accountProviderRequest(method, path);
		if (!asked || (asked.part === "provider") !== (body !== undefined))
			return refusal("INVALID_REQUEST");
		try {
			const { providers } = nativeApprovals(session).get();
			if (!providers) return refusal("UNAVAILABLE");
			if (body === undefined) return answer(await providers.routing(peer, asked.accountId));
			const choice = choiceOf(body);
			return choice
				? answer(await providers.choose(peer, { accountId: asked.accountId, ...choice }))
				: refusal("INVALID_REQUEST");
		} catch (error) {
			if (error instanceof NativeAdminError)
				return refusal(
					error.code === "INVALID_REQUEST" || error.code === "NOT_FOUND"
						? error.code
						: "UNAVAILABLE",
				);
			return refusal(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE");
		}
	}
	return Object.freeze<NativeAccountProviderApiRoutes>({
		dispatch: (peer, method, path, body) =>
			path.startsWith(AI_ACCOUNTS_BASE) ? respond(peer, method, path, body) : undefined,
	});
}

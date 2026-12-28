import {
	ACCOUNT_PROVIDER_PATH,
	ACCOUNT_PROVIDER_REQUEST_BYTES,
	ACCOUNT_ROUTING_MAX_BYTES,
	ACCOUNT_ROUTING_PATH,
} from "./account-provider-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const CHOICE = "draftyak.native.AccountProviderChoice";
const RESULT = "draftyak.native.AccountProviderResult";
const ROUTING = "draftyak.native.AccountRouting";
export const ACCOUNT_PROVIDER_SCHEMA_IDS: readonly string[] = Object.freeze([
	CHOICE,
	RESULT,
	ROUTING,
]);

const errors = [
	{ status: 400, code: "INVALID_REQUEST" },
	{ status: 403, code: "FORBIDDEN" },
	{ status: 404, code: "NOT_FOUND" },
	{ status: 503, code: "UNAVAILABLE" },
];
const parameters = [{ name: "accountId", in: "path" }] as const;

/** The two operations as documented; a route that differs from its entry is refused. */
export const ACCOUNT_PROVIDER_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	[
		"getAccountRouting",
		{
			route: {
				operationId: "getAccountRouting",
				method: "GET",
				path: ACCOUNT_ROUTING_PATH,
				request: { schemaRef: null, maxBytes: 0 },
				response: { schemaRef: ROUTING, maxBytes: ACCOUNT_ROUTING_MAX_BYTES },
				errors,
				security: { nativeOnly: true, capability: "read" },
			},
			description: "The provider the account uses, and each permission with what no longer fits it",
			parameters,
		},
	],
	[
		"chooseAccountProvider",
		{
			route: {
				operationId: "chooseAccountProvider",
				method: "PUT",
				path: ACCOUNT_PROVIDER_PATH,
				request: { schemaRef: CHOICE, maxBytes: ACCOUNT_PROVIDER_REQUEST_BYTES },
				response: { schemaRef: RESULT, maxBytes: ACCOUNT_ROUTING_MAX_BYTES },
				errors,
				security: { nativeOnly: true, capability: "admin" },
			},
			description: "What became of the choice, and what holds for the account now",
			parameters,
		},
	],
]);

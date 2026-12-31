import { AUTO_DRAFT_STOP_PATH, POLICY_MAX_BYTES, PROVIDER_WITHDRAW_PATH } from "./policy-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const TIGHTENING = "draftyak.native.PolicyTightening";
export const POLICY_SCHEMA_IDS: readonly string[] = Object.freeze([TIGHTENING]);

function described(
	operationId: string,
	path: string,
	names: readonly ("accountId" | "instanceId")[],
): readonly [string, DescribedOperation] {
	return [
		operationId,
		{
			route: {
				operationId,
				method: "POST",
				path,
				request: { schemaRef: null, maxBytes: 0 },
				response: { schemaRef: TIGHTENING, maxBytes: POLICY_MAX_BYTES },
				errors: [
					{ status: 400, code: "INVALID_REQUEST" },
					{ status: 403, code: "FORBIDDEN" },
					{ status: 503, code: "UNAVAILABLE" },
				],
				security: { nativeOnly: true, capability: "admin" },
			},
			description: "What was taken back",
			parameters: names.map((name) => ({ name, in: "path" as const })),
		},
	];
}

/** The policy operations as documented; a route that differs from its entry is refused. */
export const POLICY_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	described("withdrawProvider", PROVIDER_WITHDRAW_PATH, ["accountId", "instanceId"]),
	described("stopAutoDraft", AUTO_DRAFT_STOP_PATH, ["accountId"]),
]);

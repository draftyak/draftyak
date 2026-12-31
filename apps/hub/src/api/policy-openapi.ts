import { AUTO_DRAFT_STOP_PATH, POLICY_MAX_BYTES, PROVIDER_WITHDRAW_PATH } from "./policy-paths.ts";

export interface PolicyApiParameter {
	readonly name: "accountId" | "instanceId";
	readonly in: "path";
	readonly required: true;
}
interface PolicyOperation {
	readonly route: Readonly<Record<string, unknown>>;
	readonly description: string;
	readonly parameters: readonly PolicyApiParameter[];
}

const TIGHTENING = "draftyak.native.PolicyTightening";
export const POLICY_SCHEMA_IDS: readonly string[] = Object.freeze([TIGHTENING]);

function described(
	operationId: string,
	path: string,
	names: readonly PolicyApiParameter["name"][],
): readonly [string, PolicyOperation] {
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
			parameters: names.map((name) => ({ name, in: "path", required: true })),
		},
	];
}

/** The policy operations as documented; a route that differs from its entry is refused. */
export const POLICY_OPERATIONS: ReadonlyMap<string, PolicyOperation> = new Map([
	described("withdrawProvider", PROVIDER_WITHDRAW_PATH, ["accountId", "instanceId"]),
	described("stopAutoDraft", AUTO_DRAFT_STOP_PATH, ["accountId"]),
]);

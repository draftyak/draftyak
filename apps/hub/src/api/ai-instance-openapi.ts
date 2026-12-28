import { AI_INSTANCES_MAX_BYTES, AI_INSTANCES_PATH } from "./ai-instance-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const LIST = "draftyak.native.AiInstanceList";
export const AI_INSTANCE_SCHEMA_IDS: readonly string[] = Object.freeze([LIST]);

/** The instance list as documented; a route that differs from its entry is refused. */
export const AI_INSTANCE_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	[
		"listAiInstances",
		{
			route: {
				operationId: "listAiInstances",
				method: "GET",
				path: AI_INSTANCES_PATH,
				request: { schemaRef: null, maxBytes: 0 },
				response: { schemaRef: LIST, maxBytes: AI_INSTANCES_MAX_BYTES },
				errors: [
					{ status: 400, code: "INVALID_REQUEST" },
					{ status: 403, code: "FORBIDDEN" },
					{ status: 503, code: "UNAVAILABLE" },
				],
				security: { nativeOnly: true, capability: "read" },
			},
			description: "AI instances of the owner, the oldest first",
		},
	],
]);

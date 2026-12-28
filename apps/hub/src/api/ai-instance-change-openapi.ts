import {
	AI_INSTANCE_MAX_BYTES,
	AI_INSTANCE_PATH,
	AI_INSTANCE_REMOVAL_MAX_BYTES,
	AI_INSTANCE_REMOVE_PATH,
} from "./ai-instance-change-paths.ts";
import { AI_INSTANCES_PATH } from "./ai-instance-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const NEW = "draftyak.native.NewAiInstance";
const CHANGE = "draftyak.native.AiInstanceChange";
const SAVED = "draftyak.native.AiInstanceSaved";
const REMOVAL = "draftyak.native.AiInstanceRemoval";
export const AI_INSTANCE_CHANGE_SCHEMA_IDS: readonly string[] = Object.freeze([
	NEW,
	CHANGE,
	SAVED,
	REMOVAL,
]);

function described(
	operationId: string,
	method: "POST" | "PUT",
	path: string,
	schemaRef: string | null,
	description: string,
): readonly [string, DescribedOperation] {
	return [
		operationId,
		{
			route: {
				operationId,
				method,
				path,
				request: { schemaRef, maxBytes: schemaRef === null ? 0 : AI_INSTANCE_MAX_BYTES },
				response:
					schemaRef === null
						? { schemaRef: REMOVAL, maxBytes: AI_INSTANCE_REMOVAL_MAX_BYTES }
						: { schemaRef: SAVED, maxBytes: AI_INSTANCE_MAX_BYTES },
				errors: [
					{ status: 400, code: "INVALID_REQUEST" },
					{ status: 403, code: "FORBIDDEN" },
					{ status: 503, code: "UNAVAILABLE" },
				],
				security: { nativeOnly: true, capability: "admin" },
			},
			description,
			...(path === AI_INSTANCES_PATH ? {} : { parameters: [{ name: "instanceId", in: "path" }] }),
		},
	];
}

/** The changes to AI instances as documented; a route that differs from its entry is refused. */
export const AI_INSTANCE_CHANGE_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	described("createAiInstance", "POST", AI_INSTANCES_PATH, NEW, "The new AI instance, or why not"),
	described(
		"changeAiInstance",
		"PUT",
		AI_INSTANCE_PATH,
		CHANGE,
		"The changed AI instance, or why not",
	),
	described(
		"removeAiInstance",
		"POST",
		AI_INSTANCE_REMOVE_PATH,
		null,
		"The removal of an AI instance and what its owner still has to know",
	),
]);

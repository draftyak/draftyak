import {
	DRAFT_ASK_MAX_BYTES,
	DRAFT_RUN_MAX_BYTES,
	DRAFT_RUN_PATH,
	DRAFT_RUN_STOP_PATH,
	DRAFT_RUNS_PATH,
} from "./draft-run-paths.ts";
import type { NativeApiErrorCode } from "./router.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const ASK = "draftyak.native.DraftAsk";
const ANSWER = "draftyak.native.DraftAskAnswer";
const RUN = "draftyak.native.DraftRun";
export const DRAFT_RUN_SCHEMA_IDS: readonly string[] = Object.freeze([ASK, ANSWER, RUN]);

export interface NativeDraftRunApiRouteDescriptor {
	readonly operationId: "askForDraft" | "getDraftRun" | "stopDraftRun";
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly request: Readonly<{ schemaRef: string | null; maxBytes: number }>;
	readonly response: Readonly<{ schemaRef: string; maxBytes: number }>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" | "draft" }>;
}

const errors = Object.freeze([
	Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const),
	Object.freeze({ status: 403, code: "FORBIDDEN" } as const),
	Object.freeze({ status: 404, code: "NOT_FOUND" } as const),
	Object.freeze({ status: 503, code: "UNAVAILABLE" } as const),
]);
const runId = Object.freeze({ name: "runId", in: "path" } as const);

function described(
	route: Pick<NativeDraftRunApiRouteDescriptor, "operationId" | "method" | "path">,
	capability: "read" | "draft",
	description: string,
	ask = false,
): DescribedOperation & { readonly route: NativeDraftRunApiRouteDescriptor } {
	return Object.freeze({
		route: Object.freeze({
			...route,
			request: Object.freeze(
				ask ? { schemaRef: ASK, maxBytes: DRAFT_ASK_MAX_BYTES } : { schemaRef: null, maxBytes: 0 },
			),
			response: Object.freeze({ schemaRef: ask ? ANSWER : RUN, maxBytes: DRAFT_RUN_MAX_BYTES }),
			errors,
			security: Object.freeze({ nativeOnly: true, capability } as const),
		}),
		description,
		...(ask ? {} : { parameters: [runId] }),
	});
}

const OPERATIONS = Object.freeze([
	described(
		{ operationId: "askForDraft", method: "POST", path: DRAFT_RUNS_PATH },
		"draft",
		"Whether a run for the draft started, and the run",
		true,
	),
	described(
		{ operationId: "getDraftRun", method: "GET", path: DRAFT_RUN_PATH },
		"read",
		"Draft run",
	),
	described(
		{ operationId: "stopDraftRun", method: "POST", path: DRAFT_RUN_STOP_PATH },
		"draft",
		"The run as it ended, stopped or not",
	),
]);

/** The draft run operations. The document refuses a route that differs from its entry. */
export const DRAFT_RUN_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map(
	OPERATIONS.map((operation) => [operation.route.operationId, operation]),
);
export const NATIVE_DRAFT_RUN_API_ROUTE_DESCRIPTORS: readonly NativeDraftRunApiRouteDescriptor[] =
	Object.freeze(OPERATIONS.map(({ route }) => route));

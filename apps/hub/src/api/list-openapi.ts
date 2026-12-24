import {
	AUDIT_PAGE_MAX_BYTES,
	AUDIT_PATH,
	DEVICE_PAGE_MAX_BYTES,
	DEVICES_PATH,
} from "./list-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const DEVICES = "draftyak.native.DevicePage";
const AUDIT = "draftyak.native.AuditPage";
export const LIST_SCHEMA_IDS: readonly string[] = Object.freeze([DEVICES, AUDIT]);

function described(
	operationId: string,
	path: string,
	schemaRef: string,
	maxBytes: number,
	description: string,
	cursor: "afterId" | "beforeId",
): readonly [string, DescribedOperation] {
	return [
		operationId,
		{
			route: {
				operationId,
				method: "GET",
				path,
				request: { schemaRef: null, maxBytes: 0 },
				response: { schemaRef, maxBytes },
				errors: [
					{ status: 400, code: "INVALID_REQUEST" },
					{ status: 403, code: "FORBIDDEN" },
					{ status: 503, code: "UNAVAILABLE" },
				],
				security: { nativeOnly: true, capability: "admin" },
			},
			description,
			parameter: { name: cursor, in: "query" },
		},
	];
}

/** The two lists as documented; a route that differs from its entry is refused. */
export const LIST_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	described("pageDevices", DEVICES_PATH, DEVICES, DEVICE_PAGE_MAX_BYTES, "Device page", "afterId"),
	described(
		"pageAudit",
		AUDIT_PATH,
		AUDIT,
		AUDIT_PAGE_MAX_BYTES,
		"Audit page, newest event first",
		"beforeId",
	),
]);

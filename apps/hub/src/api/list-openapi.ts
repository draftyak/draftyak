import {
	AUDIT_PAGE_MAX_BYTES,
	AUDIT_PATH,
	DEVICE_PAGE_MAX_BYTES,
	DEVICES_PATH,
	MAILBOX_PAGE_MAX_BYTES,
	MAILBOXES_PATH,
	PLUGIN_LIST_MAX_BYTES,
	PLUGINS_PATH,
} from "./list-paths.ts";
import type { DescribedOperation } from "./scheduling-openapi.ts";

const DEVICES = "draftyak.native.DevicePage";
const PLUGINS = "draftyak.native.PluginList";
const AUDIT = "draftyak.native.AuditPage";
const MAILBOXES = "draftyak.native.MailboxPage";
export const LIST_SCHEMA_IDS: readonly string[] = Object.freeze([
	DEVICES,
	PLUGINS,
	AUDIT,
	MAILBOXES,
]);

function described(
	operationId: string,
	path: string,
	schemaRef: string,
	maxBytes: number,
	description: string,
	cursor?: "afterId" | "beforeId",
	capability: "read" | "admin" = "admin",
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
				security: { nativeOnly: true, capability },
			},
			description,
			...(cursor === undefined ? {} : { parameter: { name: cursor, in: "query" } }),
		},
	];
}

/** The lists as documented; a route that differs from its entry is refused. */
export const LIST_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	described("pageDevices", DEVICES_PATH, DEVICES, DEVICE_PAGE_MAX_BYTES, "Device page", "afterId"),
	described("listPlugins", PLUGINS_PATH, PLUGINS, PLUGIN_LIST_MAX_BYTES, "Built-in plugins"),
	described(
		"pageAudit",
		AUDIT_PATH,
		AUDIT,
		AUDIT_PAGE_MAX_BYTES,
		"Audit page, newest event first",
		"beforeId",
	),
	described(
		"pageMailboxes",
		MAILBOXES_PATH,
		MAILBOXES,
		MAILBOX_PAGE_MAX_BYTES,
		"Mailbox page: how current each connected mailbox is",
		"afterId",
		"read",
	),
]);

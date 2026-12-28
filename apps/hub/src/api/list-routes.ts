import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import type { HubSession } from "../lifecycle/session.ts";
import {
	AUDIT_PAGE_MAX_BYTES,
	AUDIT_PATH,
	DEVICE_PAGE_MAX_BYTES,
	DEVICES_PATH,
	listMaxBytes,
	MAILBOX_PAGE_MAX_BYTES,
	MAILBOXES_PATH,
	PLUGIN_LIST_MAX_BYTES,
	PLUGINS_PATH,
} from "./list-paths.ts";
import { createNativeListReads } from "./list-reads.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeListApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}
export interface NativeListApiRouteDescriptor {
	readonly operationId: "pageDevices" | "listPlugins" | "pageAudit" | "pageMailboxes";
	readonly method: "GET";
	readonly path:
		| typeof DEVICES_PATH
		| typeof PLUGINS_PATH
		| typeof AUDIT_PATH
		| typeof MAILBOXES_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{
		schemaRef:
			| "draftyak.native.DevicePage"
			| "draftyak.native.PluginList"
			| "draftyak.native.AuditPage"
			| "draftyak.native.MailboxPage";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<Readonly<{ status: 400 | 403 | 503; code: NativeApiErrorCode }>>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" | "admin" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

function descriptor(
	operationId: NativeListApiRouteDescriptor["operationId"],
	path: NativeListApiRouteDescriptor["path"],
	schemaRef: NativeListApiRouteDescriptor["response"]["schemaRef"],
	maxBytes: number,
	capability: NativeListApiRouteDescriptor["security"]["capability"] = "admin",
): NativeListApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method: "GET",
		path,
		request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
		response: Object.freeze({ schemaRef, maxBytes }),
		errors: Object.freeze([invalid, forbidden, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability }),
	});
}

export const NATIVE_LIST_API_ROUTE_DESCRIPTORS: readonly NativeListApiRouteDescriptor[] =
	Object.freeze([
		descriptor("pageDevices", DEVICES_PATH, "draftyak.native.DevicePage", DEVICE_PAGE_MAX_BYTES),
		descriptor("listPlugins", PLUGINS_PATH, "draftyak.native.PluginList", PLUGIN_LIST_MAX_BYTES),
		descriptor("pageAudit", AUDIT_PATH, "draftyak.native.AuditPage", AUDIT_PAGE_MAX_BYTES),
		descriptor(
			"pageMailboxes",
			MAILBOXES_PATH,
			"draftyak.native.MailboxPage",
			MAILBOX_PAGE_MAX_BYTES,
			"read",
		),
	]);

const encoder = new TextEncoder();
function errorResponse({
	status,
	code,
}: NativeListApiRouteDescriptor["errors"][number]): NativeApiResponse {
	return Object.freeze({ status, body: encoder.encode(`{"code":"${code}"}`) });
}

/** Null asks for the first page. Undefined is a query that the list does not take. */
function positionOf(path: string, list: string, name: string): string | null | undefined {
	if (path === list) return null;
	const cursor = `${list}?${name}=`;
	const id = path.startsWith(cursor) ? path.slice(cursor.length) : undefined;
	return Ulid.safeParse(id).success ? id : undefined;
}

/** The lists behind the Devices, Plugins, Audit and Accounts screens. None can change anything. */
export function createNativeListApiRoutes(session: HubSession): NativeListApiRoutes {
	const reads = createNativeListReads(session);
	function page(peer: NativeDevicePeer, path: string): object | undefined {
		if (path.startsWith(PLUGINS_PATH))
			return path === PLUGINS_PATH ? reads.listPlugins(peer) : undefined;
		if (path.startsWith(DEVICES_PATH)) {
			const afterId = positionOf(path, DEVICES_PATH, "afterId");
			return afterId === undefined ? undefined : reads.pageDevices(peer, afterId);
		}
		if (path.startsWith(MAILBOXES_PATH)) {
			const afterId = positionOf(path, MAILBOXES_PATH, "afterId");
			return afterId === undefined ? undefined : reads.pageMailboxes(peer, afterId);
		}
		const beforeId = positionOf(path, AUDIT_PATH, "beforeId");
		return beforeId === undefined ? undefined : reads.pageAudit(peer, beforeId);
	}
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (typeof method !== "string" || typeof path !== "string") return errorResponse(invalid);
			const maxBytes = listMaxBytes(path);
			if (maxBytes === undefined) return undefined;
			if (method !== "GET" || body !== undefined) return errorResponse(invalid);
			try {
				const found = page(peer, path);
				if (found === undefined) return errorResponse(invalid);
				const bytes = encoder.encode(canonicalize(found));
				return bytes.byteLength > maxBytes
					? errorResponse(unavailable)
					: Object.freeze({ status: 200, body: bytes });
			} catch (error) {
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? forbidden : unavailable);
			}
		},
	});
}

import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { ModuleAnswer } from "../../identity/pending-admin/registered.ts";

/**
 * Where a device that approved a composed module's operation asks what it opens next. The module
 * alone decides the answer; the hub admits only a confirmed device with the admin right.
 */
export const OPERATION_AUTHORIZATION_ROUTE: {
	readonly id: "operation-authorization";
	readonly method: "GET";
	readonly path: "/device/v1/ai/<id>/authorization";
	readonly capability: "admin";
	readonly confirmation: "confirmed";
} = Object.freeze({
	id: "operation-authorization",
	method: "GET",
	path: "/device/v1/ai/<id>/authorization",
	capability: "admin",
	confirmation: "confirmed",
} as const);
export const OPERATION_AUTHORIZATION_BYTES = 16_384;

export interface OperationAuthorizationRequest {
	readonly route: "operation-authorization";
	readonly id: string;
}

const [PREFIX = "", SUFFIX = ""] = OPERATION_AUTHORIZATION_ROUTE.path.split("<id>");
const target = /^[^/?#]+$/;

/** The path's operation, `undefined` for another path and null for one that isn't an id. */
export function operationAuthorizationId(path: string): string | null | undefined {
	if (!path.startsWith(PREFIX) || !path.endsWith(SUFFIX)) return undefined;
	const id = path.slice(PREFIX.length, -SUFFIX.length);
	return target.test(id) ? (Ulid.safeParse(id).data ?? null) : undefined;
}

/** The answer's bytes, or undefined when it is too long. */
export function encodeOperationAuthorization({ body }: ModuleAnswer): Buffer | undefined {
	const bytes = Buffer.from(canonicalize(body), "utf8");
	return bytes.byteLength <= OPERATION_AUTHORIZATION_BYTES ? bytes : undefined;
}

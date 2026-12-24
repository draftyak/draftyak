import { isProxy } from "node:util/types";
import { DeviceCapability } from "@draftyak/protocol/entities/device";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid, UtcMs } from "@draftyak/protocol/scalars";
import * as z from "zod";

// The fixed values of the hub's sign-in, ported from spike S7 (src/auth.ts) and ADR 0009.
export const SIWC_ISSUER = "https://auth.openai.com";
export const SIWC_ISSUER_HOST = "auth.openai.com";
export const SIWC_AUTHORIZATION_PATH = "/api/accounts/authorize";
export const SIWC_API_ORIGIN = "https://api.openai.com";
export const SIWC_API_HOST = "api.openai.com";
export const SIWC_RESOURCE = "https://api.openai.com/v1";
export const SIWC_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES: readonly string[] = Object.freeze([
	"openid",
	"profile",
	"email",
	"offline_access",
	"resource.invoke",
	SIWC_PLAN_SCOPE,
]);
export const SIWC_REGISTRATION_CLIENT_ID = "dynamic_agent_client";
export const SIWC_AGENT_NAME_HINT = "DraftYak";
export interface SiwcCallback {
	readonly host: string;
	readonly port: number;
	readonly path: string;
}
export const SIWC_CALLBACK: SiwcCallback = Object.freeze({
	host: "127.0.0.1",
	port: 1455,
	path: "/auth/callback",
});
// How long a sign-in attempt stays open, and the caps on its URL, its answer and an error.
export const SIWC_WINDOW_MS = 600_000;
export const SIWC_AUTHORIZATION_URL_MAX = 8192;
export const SIWC_AUTHORIZATION_RESPONSE_BYTES = 16_384;
export const SIWC_ERROR_BYTES = 1024;

export interface SiwcFixedValues {
	readonly issuer: string;
	readonly issuerHost: string;
	readonly authorizationPath: string;
	readonly apiOrigin: string;
	readonly apiHost: string;
	readonly resource: string;
	readonly scopes: readonly string[];
	readonly planScope: string;
	readonly registrationClientId: string;
	readonly agentNameHint: string;
	readonly callback: SiwcCallback;
	readonly windowMs: number;
	readonly authorizationUrlMax: number;
}
export const SIWC_FIXED_VALUES: SiwcFixedValues = Object.freeze({
	issuer: SIWC_ISSUER,
	issuerHost: SIWC_ISSUER_HOST,
	authorizationPath: SIWC_AUTHORIZATION_PATH,
	apiOrigin: SIWC_API_ORIGIN,
	apiHost: SIWC_API_HOST,
	resource: SIWC_RESOURCE,
	scopes: SIWC_SCOPES,
	planScope: SIWC_PLAN_SCOPE,
	registrationClientId: SIWC_REGISTRATION_CLIENT_ID,
	agentNameHint: SIWC_AGENT_NAME_HINT,
	callback: SIWC_CALLBACK,
	windowMs: SIWC_WINDOW_MS,
	authorizationUrlMax: SIWC_AUTHORIZATION_URL_MAX,
});

export interface SiwcL2Route {
	readonly id: string;
	readonly method: "GET";
	readonly path: string;
	readonly role: "device";
	readonly confirmation: "confirmed";
	readonly capability: "admin";
	readonly binding: "approver";
	readonly request: "none";
	readonly requestBytes: number;
	readonly responseBytes: number;
	readonly response: "SiwcAuthorization";
}
// <id> is the connect operation OperationCreated named, which admin.v1 signs as op. Only the
// device that approved it may read its sign-in.
const authorization: SiwcL2Route = Object.freeze({
	id: "authorization",
	method: "GET",
	path: "/device/v1/ai/<id>/authorization",
	role: "device",
	confirmation: "confirmed",
	capability: "admin",
	binding: "approver",
	request: "none",
	requestBytes: 0,
	responseBytes: SIWC_AUTHORIZATION_RESPONSE_BYTES,
	response: "SiwcAuthorization",
});
export const SIWC_L2_ROUTES: readonly SiwcL2Route[] = Object.freeze([authorization]);

// The closed set the route answers with, each with its status. The one list of codes: the status
// table and the error schema both come from it.
const errorStatuses = [
	["INVALID_REQUEST", 400],
	["FORBIDDEN", 403],
	["NOT_FOUND", 404],
	["TOO_LARGE", 413],
	["STALE", 409],
	["PORT_IN_USE", 409],
	["UNAVAILABLE", 503],
] as const;
export type SiwcL2ErrorCode = (typeof errorStatuses)[number][0];
export const SIWC_L2_ERRORS: Readonly<Record<SiwcL2ErrorCode, number>> = Object.freeze(
	Object.fromEntries(errorStatuses) as Record<SiwcL2ErrorCode, number>,
);
const errorCodes = errorStatuses.map(([code]) => code) as [SiwcL2ErrorCode, ...SiwcL2ErrorCode[]];
export interface SiwcL2Error {
	readonly code: SiwcL2ErrorCode;
}
export const SiwcL2Error: z.ZodType<SiwcL2Error> = z.strictObject({ code: z.enum(errorCodes) });

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const nativeByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get;
const nativeByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get;
const nativeBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get;
const nativeTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get;
const isView = ArrayBuffer.isView;
const ByteArray = Uint8Array;
const setBytes = Uint8Array.prototype.set;

// The received view's bytes, bounded before anything is copied, as the device API reads them.
function copyByteView(value: unknown, limit: number): Uint8Array | undefined {
	try {
		if (!isView(value) || nativeTag?.call(value) !== "Uint8Array") return undefined;
		const length: number | undefined = nativeByteLength?.call(value);
		if (length === undefined || length > limit) return undefined;
		const view = new ByteArray(nativeBuffer?.call(value), nativeByteOffset?.call(value), length);
		const copy = new ByteArray(length);
		setBytes.call(copy, view);
		return copy;
	} catch {
		return undefined;
	}
}

const errorFits = (value: unknown, status: number): boolean => {
	const parsed = SiwcL2Error.safeParse(value);
	return parsed.success && SIWC_L2_ERRORS[parsed.data.code] === status;
};
/** An error answer with the code's own status, its canonical JSON at most 1 KiB. */
export function checkSiwcL2Error(value: unknown, status: number): boolean {
	try {
		const text = canonicalize(value);
		return Buffer.byteLength(text) <= SIWC_ERROR_BYTES && errorFits(parseStrict(text), status);
	} catch {
		return false;
	}
}
/** A received error answer, refused over 1 KiB before it is parsed. */
export function checkSiwcL2ErrorBytes(bytes: Uint8Array, status: number): boolean {
	try {
		const received = copyByteView(bytes, SIWC_ERROR_BYTES);
		return received !== undefined && errorFits(parseStrict(received), status);
	} catch {
		return false;
	}
}

function visibleAscii(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x21 || code > 0x7e) return false;
	}
	return true;
}
interface UrlParts {
	readonly scheme: string;
	readonly userinfo: string | undefined;
	readonly host: string;
	readonly path: string;
	readonly query: string | undefined;
	readonly fragment: string | undefined;
}
// RFC 3986's split of an absolute URL, on visible ASCII only, so Rust cuts at the same places.
function splitUrl(text: string): UrlParts | undefined {
	if (!visibleAscii(text)) return undefined;
	const schemeEnd = text.indexOf("://");
	if (schemeEnd < 0) return undefined;
	let rest = text.slice(schemeEnd + 3);
	const hash = rest.indexOf("#");
	const fragment = hash < 0 ? undefined : rest.slice(hash + 1);
	if (hash >= 0) rest = rest.slice(0, hash);
	const mark = rest.indexOf("?");
	const query = mark < 0 ? undefined : rest.slice(mark + 1);
	if (mark >= 0) rest = rest.slice(0, mark);
	const slash = rest.indexOf("/");
	const authority = slash < 0 ? rest : rest.slice(0, slash);
	const at = authority.lastIndexOf("@");
	return {
		scheme: text.slice(0, schemeEnd),
		userinfo: at < 0 ? undefined : authority.slice(0, at),
		host: authority.slice(at + 1),
		path: slash < 0 ? "" : rest.slice(slash),
		query,
		fragment,
	};
}
// RFC 3986 query characters, with each percent sign starting a two-digit escape.
const QUERY = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*$/;

/**
 * The issuer's authorization endpoint with the hub's query, in at most 8,192 visible ASCII
 * characters: https and exactly the issuer's host (no port, case variant, trailing dot or
 * address), no userinfo, exactly the path, a non-empty RFC 3986 query and no fragment.
 */
export function checkSiwcAuthorizationUrl(value: unknown): boolean {
	if (typeof value !== "string" || value.length > SIWC_AUTHORIZATION_URL_MAX) return false;
	const url = splitUrl(value);
	return (
		url !== undefined &&
		url.scheme === "https" &&
		url.host === SIWC_ISSUER_HOST &&
		url.userinfo === undefined &&
		url.path === SIWC_AUTHORIZATION_PATH &&
		url.query !== undefined &&
		url.query !== "" &&
		QUERY.test(url.query) &&
		url.fragment === undefined
	);
}
// JSON Schema gets the same rule as a pattern and a cap, which the tests compare with the check.
export const SiwcAuthorizationUrl: z.ZodString = z
	.string()
	.refine(checkSiwcAuthorizationUrl, { message: "outside its form" })
	.meta({
		description: "The issuer's authorization endpoint with the hub's query.",
		pattern:
			"^https://auth\\.openai\\.com/api/accounts/authorize\\?(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})+$",
		maxLength: SIWC_AUTHORIZATION_URL_MAX,
	});

// The hub's answer: the connect operation, the URL its browser opens, and when the attempt ends.
export interface SiwcAuthorization {
	readonly id: string;
	readonly authorizationUrl: string;
	readonly expiresAt: number;
	readonly remainingMs: number;
}
export const SiwcAuthorization: z.ZodType<SiwcAuthorization> = z.strictObject({
	id: Ulid,
	authorizationUrl: SiwcAuthorizationUrl,
	expiresAt: UtcMs,
	remainingMs: z.int().min(0).max(SIWC_WINDOW_MS),
});
export const SIWC_L2_SCHEMAS: Readonly<Record<string, z.ZodType>> = Object.freeze({
	SiwcAuthorization,
	SiwcL2Error,
});

type Direction = "request" | "response";
const findRoute = (routeId: unknown): SiwcL2Route | undefined =>
	SIWC_L2_ROUTES.find((route) => route.id === routeId);

export function checkSiwcL2Length(
	routeId: string,
	direction: Direction,
	byteLength: number,
): boolean {
	const route = findRoute(routeId);
	return (
		route !== undefined &&
		(direction === "request" || direction === "response") &&
		Number.isSafeInteger(byteLength) &&
		byteLength >= 0 &&
		byteLength <= (direction === "request" ? route.requestBytes : route.responseBytes)
	);
}
/** The route takes no body: only an absent one passes. */
export function checkSiwcL2Request(routeId: string, value: unknown): boolean {
	return findRoute(routeId)?.request === "none" && value === undefined;
}
/** The route takes no body: an empty one is refused too. */
export function checkSiwcL2RequestBytes(routeId: string, bytes: Uint8Array | undefined): boolean {
	return findRoute(routeId)?.request === "none" && bytes === undefined;
}

function answer(route: SiwcL2Route, value: unknown): SiwcAuthorization | undefined {
	const parsed = SIWC_L2_SCHEMAS[route.response]?.safeParse(value);
	return parsed?.success === true ? (parsed.data as SiwcAuthorization) : undefined;
}
// Received form: the raw length is checked before anything is copied or parsed.
function receive(routeId: unknown, bytes: unknown): SiwcAuthorization | undefined {
	try {
		const route = findRoute(routeId);
		if (route === undefined) return undefined;
		const received = copyByteView(bytes, route.responseBytes);
		return received === undefined ? undefined : answer(route, parseStrict(received));
	} catch {
		return undefined;
	}
}
/** Value form: the value's canonical JSON within the route's cap, then its schema. */
export function checkSiwcL2Response(routeId: string, value: unknown): boolean {
	try {
		const route = findRoute(routeId);
		if (route === undefined) return false;
		const text = canonicalize(value);
		return (
			Buffer.byteLength(text) <= route.responseBytes &&
			answer(route, parseStrict(text)) !== undefined
		);
	} catch {
		return false;
	}
}
/** Received form, refused over the route's cap before it is parsed; duplicate members refused. */
export function checkSiwcL2ResponseBytes(routeId: string, bytes: Uint8Array): boolean {
	return receive(routeId, bytes) !== undefined;
}

/** A fixed message: it never carries the URL, a submitted value, a member name or parser detail. */
export class SiwcL2Refused extends Error {
	override name = "SiwcL2Refused";
	constructor() {
		super("sign-in authorization answer refused");
	}
}
/** The checked answer to `GET /device/v1/ai/<opId>/authorization`, for that op alone. */
export function parseSiwcAuthorizationBytes(opId: string, bytes: Uint8Array): SiwcAuthorization {
	const value = receive("authorization", bytes);
	if (value === undefined || value.id !== opId) throw new SiwcL2Refused();
	return value;
}

// The peer form of the device API's admission cases.
const Peer = z.strictObject({
	role: z.string(),
	known: z.boolean(),
	revoked: z.boolean(),
	epoch: z.int().min(0),
	confirmedEpoch: z.int().min(0).nullable(),
	capabilities: z
		.array(DeviceCapability)
		.max(DeviceCapability.options.length)
		.refine((items) => new Set(items).size === items.length),
	sidecarClaim: z.boolean(),
	bootstrapDone: z.boolean(),
});
// The connect operation's binding: the calling device and the device that approved the op.
const Binding = z.strictObject({ device: Ulid, approver: Ulid.nullable() });

// A plain object's own enumerable data members, each read by its descriptor, as the device API
// reads a peer: a Proxy, another prototype, a symbol key, a hidden member or an accessor is refused.
function plainData(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || isProxy(value) || Array.isArray(value))
		return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const data: Record<string, unknown> = Object.create(null);
	for (const name of Reflect.ownKeys(value)) {
		if (typeof name !== "string") return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, name);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
		data[name] = descriptor.value;
	}
	return data;
}
function capabilityData(value: unknown): unknown[] | undefined {
	if (isProxy(value) || !Array.isArray(value)) return undefined;
	const length = value.length;
	if (length > DeviceCapability.options.length) return undefined;
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		result.push(descriptor.value);
	}
	return result;
}
function peerData(peer: unknown): Record<string, unknown> | undefined {
	const data = plainData(peer);
	if (data === undefined) return undefined;
	for (const name of Object.keys(Peer.shape)) if (!Object.hasOwn(data, name)) return undefined;
	const capabilities = capabilityData(data.capabilities);
	if (capabilities === undefined) return undefined;
	data.capabilities = capabilities;
	return data;
}

export type SiwcL2Admission = "admit" | "FORBIDDEN" | "NOT_FOUND";
/**
 * FORBIDDEN unless the peer is a known, non-revoked device confirmed in the current epoch that
 * holds admin; then NOT_FOUND unless the op's approver is that device. An unknown route is
 * NOT_FOUND. The peer is checked before the binding, and nothing here throws.
 */
export function siwcL2Admission(routeId: string, peer: unknown, binding: unknown): SiwcL2Admission {
	try {
		const route = findRoute(routeId);
		if (route === undefined) return "NOT_FOUND";
		const parsed = Peer.safeParse(peerData(peer));
		if (!parsed.success) return "FORBIDDEN";
		const device = parsed.data;
		if (!device.known || device.revoked || device.role !== route.role) return "FORBIDDEN";
		if (device.confirmedEpoch !== device.epoch) return "FORBIDDEN";
		if (!device.capabilities.includes(route.capability)) return "FORBIDDEN";
		const bound = Binding.safeParse(plainData(binding));
		if (!bound.success || bound.data.approver === null) return "NOT_FOUND";
		return bound.data.approver === bound.data.device ? "admit" : "NOT_FOUND";
	} catch {
		return "FORBIDDEN";
	}
}

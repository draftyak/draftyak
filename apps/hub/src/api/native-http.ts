import type { IncomingMessage } from "node:http";
import { types } from "node:util";
import { INBOX_RESPONSE_BYTES } from "@draftyak/protocol/inbox-api";
import {
	GMAIL_FLOW_REQUEST_BYTES,
	hasGmailFlowBody,
} from "../channels/gmail/connection/flow-routes.ts";
import {
	ACCOUNT_ROUTING_MAX_BYTES,
	AI_ACCOUNTS_BASE,
	accountProviderRequest,
} from "./account-provider-paths.ts";
import {
	AI_INSTANCE_MAX_BYTES,
	AI_INSTANCE_REMOVAL_MAX_BYTES,
	isAiInstanceWrite,
	removedInstanceId,
} from "./ai-instance-change-paths.ts";
import { AI_INSTANCES_MAX_BYTES, isAiInstancesPath } from "./ai-instance-paths.ts";
import {
	DEVICE_CAPABILITIES_REQUEST_BYTES,
	deviceOfCapabilities,
} from "./device-capabilities-paths.ts";
import { draftRequestBytes, draftResponseBytes, isDraftApiPath } from "./draft-paths.ts";
import {
	DRAFT_RUN_MAX_BYTES,
	draftRunRequestBytes,
	isBodylessDraftRunWrite,
	isDraftRunPath,
} from "./draft-run-paths.ts";
import { AI_INSTANCES_BASE } from "./instance-state-paths.ts";
import { listMaxBytes } from "./list-paths.ts";
import { isMailPath } from "./mail-paths.ts";
import { POLICY_BASE, takenBack } from "./policy-paths.ts";
import {
	isBodylessSchedulingWrite,
	SCHEDULED_PAGE_MAX_BYTES,
	SCHEDULED_SENDS_PATH,
	SCHEDULING_BASE,
} from "./scheduling-paths.ts";

export interface NativeHttpResponse {
	readonly status: 200 | 400 | 403 | 404 | 503;
	readonly body: Uint8Array;
}

export interface NativeHttpOperation {
	readonly method: string;
	readonly path: string;
	readonly body: Uint8Array | undefined;
}

/** The original context publishes synchronously inside its admitted operation. */
export type NativeHttpDispatch = (
	request: NativeHttpOperation,
	publish: (response: NativeHttpResponse) => void,
	deadline: number,
) => Promise<void>;

export class NativeHttpRequestError extends Error {
	readonly code = "INVALID_REQUEST";
	constructor() {
		super("INVALID_REQUEST");
	}
}

/** The settings and a new or changed AI instance have the same limit. */
const BODY_BYTES = 4096;
const ACCOUNT_BYTES = 1_048_576;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArray, "byteLength")?.get;
const backingBuffer = Object.getOwnPropertyDescriptor(typedArray, "buffer")?.get;
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;
const copyBytes = Uint8Array.prototype.set;

/** Leaves events and all other namespaces to their existing handlers. */
export function isNativeHttpPath(path: string | undefined): path is string {
	return (
		typeof path === "string" &&
		(isMailPath(path) ||
			path === "/api/v1/accounts" ||
			path.startsWith("/api/v1/accounts?") ||
			path.startsWith("/api/v1/accounts/") ||
			path === "/api/v1/settings" ||
			path.startsWith("/api/v1/settings?") ||
			path.startsWith("/api/v1/settings/") ||
			path.startsWith(SCHEDULING_BASE) ||
			path.startsWith(AI_ACCOUNTS_BASE) ||
			isAiInstancesPath(path) ||
			path.startsWith(AI_INSTANCES_BASE) ||
			path.startsWith(POLICY_BASE) ||
			listMaxBytes(path) !== undefined ||
			isDraftRunPath(path) ||
			isDraftApiPath(path) ||
			deviceOfCapabilities(path) !== undefined)
	);
}
/** Changes without a body; HTTP clients announce an empty one on every POST and PUT. */
const isBodylessWrite = (method: string, path: string): boolean =>
	isBodylessSchedulingWrite(method, path) ||
	takenBack(method, path) !== undefined ||
	removedInstanceId(method, path) !== undefined ||
	isBodylessDraftRunWrite(method, path);

/** The most bytes a change may carry; zero for a request without a body. */
function bodyLimit(method: string, path: string): number {
	if (hasGmailFlowBody(method, path)) return GMAIL_FLOW_REQUEST_BYTES;
	if (isAiInstanceWrite(method, path)) return AI_INSTANCE_MAX_BYTES;
	if (method !== "PUT")
		return draftRequestBytes(method, path) || draftRunRequestBytes(method, path);
	if (path === "/api/v1/settings" || accountProviderRequest(method, path) !== undefined)
		return BODY_BYTES;
	return deviceOfCapabilities(path) === undefined ? 0 : DEVICE_CAPABILITIES_REQUEST_BYTES;
}

/** Called only after the existing attachment validates the original HTTP headers. */
export async function readNativeHttpOperation(
	request: IncomingMessage,
): Promise<NativeHttpOperation> {
	const method = request.method;
	const path = request.url;
	if (typeof method !== "string" || !isNativeHttpPath(path) || request.aborted || request.destroyed)
		throw new NativeHttpRequestError();
	const maxBytes = bodyLimit(method, path);
	const length = request.headers["content-length"];
	let expected = 0;
	if (maxBytes > 0) {
		if (
			typeof length !== "string" ||
			!/^[1-9][0-9]{0,6}$/.test(length) ||
			Number(length) > maxBytes ||
			!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")
		)
			throw new NativeHttpRequestError();
		expected = Number(length);
	} else if (length !== undefined && !(length === "0" && isBodylessWrite(method, path))) {
		// Supplying even zero bytes differs from an absent operation body.
		throw new NativeHttpRequestError();
	}

	const body = await new Promise<Uint8Array>((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const cleanup = (): void => {
			request.off("data", data);
			request.off("end", end);
			request.off("aborted", fail);
			request.off("error", fail);
			request.off("close", fail);
		};
		const fail = (): void => {
			if (settled) return;
			settled = true;
			request.pause();
			cleanup();
			chunks.length = 0;
			reject(new NativeHttpRequestError());
		};
		const data = (chunk: unknown): void => {
			if (!Buffer.isBuffer(chunk) || chunk.byteLength > expected - total) {
				fail();
				return;
			}
			total += chunk.byteLength;
			chunks.push(chunk);
		};
		const end = (): void => {
			if (settled) return;
			if (!request.complete || total !== expected) {
				fail();
				return;
			}
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks, total));
			chunks.length = 0;
		};
		request.on("data", data);
		request.once("end", end);
		request.once("aborted", fail);
		request.once("error", fail);
		request.once("close", fail);
	});
	return Object.freeze({ method, path, body: maxBytes > 0 ? body : undefined });
}

/** Bounds the genuine router result before the attachment copies it for framing. */
export function nativeHttpResponseBytes(
	request: NativeHttpOperation,
	result: NativeHttpResponse,
): Buffer {
	if (result === null || typeof result !== "object" || types.isProxy(result))
		throw new Error("UNAVAILABLE");
	const status = Object.getOwnPropertyDescriptor(result, "status")?.value;
	const body = Object.getOwnPropertyDescriptor(result, "body")?.value;
	if (
		![200, 400, 403, 404, 503].includes(status) ||
		types.isProxy(body) ||
		!types.isUint8Array(body)
	)
		throw new Error("UNAVAILABLE");
	const buffer = backingBuffer?.call(body);
	const size = byteLength?.call(body);
	const limit = request.path.startsWith("/api/v1/accounts")
		? ACCOUNT_BYTES
		: request.method === "GET" && request.path.startsWith(SCHEDULED_SENDS_PATH)
			? SCHEDULED_PAGE_MAX_BYTES
			: isAiInstancesPath(request.path)
				? AI_INSTANCES_MAX_BYTES
				: removedInstanceId(request.method, request.path) !== undefined
					? AI_INSTANCE_REMOVAL_MAX_BYTES
					: isDraftApiPath(request.path)
						? draftResponseBytes(request.path)
						: isDraftRunPath(request.path)
							? DRAFT_RUN_MAX_BYTES
							: request.path.startsWith(AI_ACCOUNTS_BASE)
								? ACCOUNT_ROUTING_MAX_BYTES
								: (listMaxBytes(request.path) ?? BODY_BYTES);
	if (
		types.isSharedArrayBuffer(buffer) ||
		resizable?.call(buffer) === true ||
		typeof size !== "number" ||
		size > (isMailPath(request.path) ? INBOX_RESPONSE_BYTES : limit)
	)
		throw new Error("UNAVAILABLE");
	const captured = Buffer.alloc(size);
	copyBytes.call(captured, body);
	return captured;
}

import { addAbortListener } from "node:events";
import { isProxy } from "node:util/types";
import {
	HOST_JSON_MEMBER_MAX_ENTITY_BYTES,
	HOST_JSON_MEMBER_MAX_ERROR_BYTES,
	HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { BlobRef } from "@draftyak/protocol/normalized-change";
import {
	isDetached,
	type JsonMember,
	type JsonMemberDecoder,
	type JsonMemberLimits,
	type JsonMemberMessage,
	jsonMemberLimit,
} from "./decoder.ts";
import { JsonMemberRefusal, type JsonMemberRefusalCode } from "./refusal.ts";

/** Native facts about one host/fetch; only `params` comes from the plugin. */
export interface JsonMemberRequest {
	/** The calling plugin's kind. */
	readonly pluginKind: string;
	/** The broker's classification of the request. */
	readonly requestClass: string;
	readonly params: unknown;
}

/**
 * The hub-owned encrypted blob writer for one projection. Writes stage bytes; nothing is visible
 * until `commit`, which the projection calls once, only after the whole document validated.
 * `abort` discards everything staged, including after a commit that was still in flight.
 */
export interface JsonMemberWriter {
	write(bytes: Uint8Array, signal: AbortSignal): Promise<void>;
	/** `message` is what the provider says about the message that it was asked for. */
	commit(signal: AbortSignal, message?: JsonMemberMessage): Promise<BlobRef>;
	abort(): Promise<void>;
}

/** A bounded inline body for a non-2xx response, which is never projected. */
export interface JsonMemberErrorBody {
	countCompressed(byteLength: number): void;
	push(chunk: Uint8Array): void;
	end(): Uint8Array;
}

function refuse(code: JsonMemberRefusalCode): never {
	throw new JsonMemberRefusal(code);
}

function ownValue(record: object, name: string): unknown {
	const field = Object.getOwnPropertyDescriptor(record, name);
	if (field !== undefined && (!field.enumerable || !Object.hasOwn(field, "value")))
		refuse("REQUEST_INVALID");
	return field?.value;
}

/**
 * Copies plain data for the schema to read, so that none of the caller's code runs: a function, a
 * proxy, an accessor or an inherited, hidden or symbol-keyed field is refused, never read or left
 * out. Only the field `opaque` names, on the outermost object, is passed on unopened.
 */
function plainCopy(value: unknown, levels: number, opaque?: string): unknown {
	if (typeof value === "function") refuse("REQUEST_INVALID");
	if (value === null || typeof value !== "object") return value;
	if (levels === 0 || isProxy(value) || Object.getOwnPropertySymbols(value).length > 0)
		refuse("REQUEST_INVALID");
	const prototype: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value)) {
		// A dense list owns its indexes and `length`, nothing else; the contract allows 64 headers.
		if (
			prototype !== Array.prototype ||
			value.length > 64 ||
			Object.getOwnPropertyNames(value).length !== value.length + 1
		)
			refuse("REQUEST_INVALID");
		return Array.from({ length: value.length }, (_, index) =>
			plainCopy(ownValue(value, String(index)), levels - 1),
		);
	}
	if (prototype !== Object.prototype && prototype !== null) refuse("REQUEST_INVALID");
	const names = Object.getOwnPropertyNames(value);
	// The contract's largest object, params itself, has eight fields. Without a limit, a few wide
	// objects that share their values would multiply into a huge copy.
	if (names.length > 8) refuse("REQUEST_INVALID");
	// Without a prototype, a field named __proto__ stays a field, which the schema refuses.
	const copy: Record<string, unknown> = Object.create(null);
	for (const name of names) {
		const field = ownValue(value, name);
		copy[name] = name === opaque ? field : plainCopy(field, levels - 1);
	}
	return copy;
}

/**
 * Admits only an otherwise-authorized channel read: GET with the decoded-member option, without
 * `stream: true` and without a lookup permit. Returns the selected member.
 */
export function admitJsonMemberFetch(request: JsonMemberRequest): JsonMember {
	if (request === null || typeof request !== "object" || isProxy(request))
		refuse("REQUEST_INVALID");
	const raw = ownValue(request, "params");
	let params: HostFetchParams;
	try {
		// Three levels: params, its header list and one header. The ticket is opaque to the schema too.
		params = HostFetchParams.parse(plainCopy(raw, 3, "sendTicket"));
	} catch {
		// The schema can also throw an error of its own while it checks or describes a refused value.
		return refuse("REQUEST_INVALID");
	}
	const { method, saveAs, stream, lookupPermit } = params;
	if (method !== "GET" || saveAs === undefined || saveAs === "blob" || stream === true)
		refuse("REQUEST_INVALID");
	if (
		ownValue(request, "pluginKind") !== "channel" ||
		ownValue(request, "requestClass") !== "read" ||
		lookupPermit !== undefined
	)
		refuse("REQUEST_DENIED");
	return saveAs.member;
}

function captureWriter(writer: JsonMemberWriter): JsonMemberWriter {
	if (writer === null || typeof writer !== "object" || isProxy(writer)) refuse("STORAGE_FAILED");
	const write: unknown = writer.write,
		commit: unknown = writer.commit,
		abort: unknown = writer.abort;
	if (typeof write !== "function" || typeof commit !== "function" || typeof abort !== "function")
		refuse("STORAGE_FAILED");
	return Object.freeze({
		write: (bytes: Uint8Array, signal: AbortSignal) =>
			Reflect.apply(write, writer, [bytes, signal]) as Promise<void>,
		commit: (signal: AbortSignal, message?: JsonMemberMessage) =>
			Reflect.apply(
				commit,
				writer,
				message === undefined ? [signal] : [signal, message],
			) as Promise<BlobRef>,
		abort: () => Reflect.apply(abort, writer, []) as Promise<void>,
	});
}

/**
 * Settles with the step's value, or refuses: ABORTED when the signal fires first, otherwise the
 * decoder's own refusal if it has one (a transport that stopped because of it), else `code`.
 */
function step<T>(
	work: () => Promise<T>,
	code: JsonMemberRefusalCode,
	decoder: JsonMemberDecoder,
	signal: AbortSignal,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			reject(new JsonMemberRefusal("ABORTED"));
			return;
		}
		const failed = (): void => reject(decoder.failure ?? new JsonMemberRefusal(code));
		const abort = addAbortListener(signal, () => reject(new JsonMemberRefusal("ABORTED")));
		let pending: Promise<T>;
		try {
			pending = Promise.resolve(work());
		} catch {
			abort[Symbol.dispose]();
			failed();
			return;
		}
		pending.then(
			(value) => {
				abort[Symbol.dispose]();
				if (signal.aborted) reject(new JsonMemberRefusal("ABORTED"));
				else resolve(value);
			},
			() => {
				abort[Symbol.dispose]();
				if (signal.aborted) reject(new JsonMemberRefusal("ABORTED"));
				else failed();
			},
		);
	});
}

/**
 * Projects a 2xx entity through `decoder` into `writer`. The entity is the body after
 * Content-Encoding; a transport that also decompresses calls `decoder.countCompressed` for the
 * bytes it receives. Returns the committed reference only after the whole document validated and
 * storage committed. On any refusal the writer is aborted, no reference is returned and the
 * entity's iterator is closed. `messageId` is the message that the request named: only an answer
 * with this very id tells the writer how the provider labels it.
 */
export async function writeJsonMember(
	decoder: JsonMemberDecoder,
	entity: AsyncIterable<Uint8Array>,
	writer: JsonMemberWriter,
	signal: AbortSignal,
	messageId?: string,
): Promise<BlobRef> {
	const target = captureWriter(writer);
	let iterator: AsyncIterator<Uint8Array> | undefined;
	try {
		if (signal.aborted) refuse("ABORTED");
		try {
			iterator = entity[Symbol.asyncIterator]();
		} catch {
			refuse("ENTITY_FAILED");
		}
		const source = iterator;
		for (;;) {
			const next = await step(() => source.next(), "ENTITY_FAILED", decoder, signal);
			if (next.done === true) break;
			const decoded = decoder.push(next.value);
			if (decoded.byteLength > 0)
				await step(() => target.write(decoded, signal), "STORAGE_FAILED", decoder, signal);
		}
		decoder.end();
		const answer = messageId === undefined ? undefined : decoder.message();
		const message = answer?.id === messageId ? answer : undefined;
		const committed = await step(
			() => target.commit(signal, message),
			"STORAGE_FAILED",
			decoder,
			signal,
		);
		const ref = BlobRef.safeParse(committed);
		if (!ref.success) return refuse("STORAGE_FAILED");
		return Object.freeze({ ref: ref.data.ref });
	} catch (error) {
		const source = iterator;
		void Promise.resolve()
			.then(() => {
				// Read once, inside the guard: a throwing getter cannot skip the cleanup below.
				const done = source?.return;
				return typeof done === "function" ? Reflect.apply(done, source, []) : undefined;
			})
			.catch(() => {});
		try {
			await target.abort();
		} catch {
			// The refusal below is reported whether or not cleanup itself failed.
		}
		throw error instanceof JsonMemberRefusal
			? error
			: (decoder.failure ?? new JsonMemberRefusal("ENTITY_FAILED"));
	}
}

/**
 * At most 65,536 bytes after Content-Encoding, or a stricter `decompressedEntityBytes`
 * (inclusive); an excess is refused, never cut.
 */
export function createJsonMemberErrorBody(
	limits: Pick<JsonMemberLimits, "compressedEntityBytes" | "decompressedEntityBytes"> = {},
): JsonMemberErrorBody {
	const maxCompressed = jsonMemberLimit(
		limits,
		"compressedEntityBytes",
		HOST_JSON_MEMBER_MAX_ENTITY_BYTES,
	);
	const maxBody = Math.min(
		HOST_JSON_MEMBER_MAX_ERROR_BYTES,
		jsonMemberLimit(limits, "decompressedEntityBytes", HOST_JSON_MEMBER_MAX_ENTITY_BYTES),
	);
	const chunks: Uint8Array[] = [];
	let compressed = 0,
		total = 0,
		failure: JsonMemberRefusal | undefined,
		finished = false;
	const fail = (code: JsonMemberRefusalCode): never => {
		failure = new JsonMemberRefusal(code);
		throw failure;
	};
	const usable = (): void => {
		if (failure !== undefined) throw failure;
		if (finished) fail("ENTITY_FAILED");
	};
	return Object.freeze({
		countCompressed(byteLength: number): void {
			usable();
			if (!Number.isSafeInteger(byteLength) || byteLength < 0) fail("ENTITY_FAILED");
			compressed += byteLength;
			if (compressed > maxCompressed) fail("COMPRESSED_TOO_LARGE");
		},
		push(chunk: Uint8Array): void {
			usable();
			if (!(chunk instanceof Uint8Array) || isProxy(chunk) || isDetached(chunk))
				fail("ENTITY_FAILED");
			if (total + chunk.byteLength > maxBody) fail("ERROR_BODY_TOO_LARGE");
			// A copy: a Buffer's slice() is a view of memory the transport may reuse.
			chunks.push(new Uint8Array(chunk));
			total += chunk.byteLength;
		},
		end(): Uint8Array {
			usable();
			finished = true;
			return new Uint8Array(Buffer.concat(chunks, total));
		},
	});
}

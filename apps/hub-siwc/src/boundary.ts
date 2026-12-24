import { isArrayBuffer, isProxy } from "node:util/types";
import { canonicalize } from "@draftyak/protocol/jcs";

// record, fields, bytes and exactBody, ported from apps/hub/src/plugins/broker/ai/boundary.ts.
// Each check refuses through the refuse they are given, so its refusal is the hub's own; as in the
// hub's copy, bytes() still throws a TypeError for a DataView under Uint8Array's prototype.

export interface SiwcBoundary {
	readonly record: (value: unknown) => Record<string, unknown>;
	readonly fields: (
		value: unknown,
		allowed: readonly string[],
		required?: readonly string[],
	) => Record<string, unknown>;
	/** A detached copy of a request body, in the forms and within the cap the hub's capture takes. */
	readonly bytes: (value: unknown) => Uint8Array;
	readonly exactBody: (actual: unknown, expected: unknown) => void;
}

// The hub's MAX_AI_REQUEST_BYTES.
const MAX_BODY_BYTES = 8_388_608;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (name: string) => Object.getOwnPropertyDescriptor(typedArray, name)?.get;
const BUFFER = getter("buffer");
const OFFSET = getter("byteOffset");
const LENGTH = getter("byteLength");
const DETACHED = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;

export function siwcBoundary(refuse: () => never): SiwcBoundary {
	function record(value: unknown): Record<string, unknown> {
		if (value === null || typeof value !== "object" || isProxy(value)) refuse();
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) refuse();
		return value as Record<string, unknown>;
	}

	function fields(
		value: unknown,
		allowed: readonly string[],
		required: readonly string[] = allowed,
	): Record<string, unknown> {
		const source = record(value);
		const own = Reflect.ownKeys(source);
		if (own.some((key) => typeof key !== "string" || !allowed.includes(key))) refuse();
		const result: Record<string, unknown> = Object.create(null);
		for (const name of own) {
			const descriptor = Object.getOwnPropertyDescriptor(source, name);
			if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) refuse();
			result[name as string] = descriptor.value;
		}
		if (required.some((name) => !Object.hasOwn(result, name))) refuse();
		return result;
	}

	// A Uint8Array or Buffer itself, never a proxy, shared memory or a detached buffer, read by the
	// native getters.
	function bytes(value: unknown): Uint8Array {
		if (!ArrayBuffer.isView(value)) refuse();
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype) refuse();
		const buffer = BUFFER?.call(value) as ArrayBufferLike;
		const offset = OFFSET?.call(value) as number;
		const length = LENGTH?.call(value) as number;
		if (buffer instanceof SharedArrayBuffer || length > MAX_BODY_BYTES) refuse();
		if (isArrayBuffer(buffer) && DETACHED?.call(buffer) === true) refuse();
		const output = new Uint8Array(length);
		output.set(new Uint8Array(buffer, offset, length));
		return output;
	}

	function exactBody(actual: unknown, expected: unknown): void {
		if (canonicalize(actual) !== canonicalize(expected)) refuse();
	}

	return Object.freeze({ record, fields, bytes, exactBody });
}

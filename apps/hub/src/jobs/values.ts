import { types } from "node:util";
import { Ulid } from "@draftyak/protocol/scalars";

export class WorkError extends Error {
	readonly code: "input" | "scope" | "data" | "lease";
	constructor(code: "input" | "scope" | "data" | "lease") {
		super(`Durable work ${code} refused`);
		this.name = "WorkError";
		this.code = code;
	}
}

export function integer(
	value: unknown,
	minimum: number = 0,
	maximum: number = Number.MAX_SAFE_INTEGER,
): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < minimum ||
		value > maximum
	)
		throw new WorkError("input");
	return value;
}

export function id(value: unknown): string {
	if (typeof value !== "string" || value.length !== 26 || !Ulid.safeParse(value).success)
		throw new WorkError("input");
	return value;
}

/** Snapshot only inert, explicitly named fields; never invoke caller getters or Proxy traps. */
export function fields(
	raw: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Readonly<Record<string, unknown>> {
	if (raw === null || typeof raw !== "object" || types.isProxy(raw) || Array.isArray(raw))
		throw new WorkError("input");
	const names = Reflect.ownKeys(raw);
	const result: Record<string, unknown> = Object.create(null);
	for (const name of names) {
		if (typeof name !== "string" || (!required.includes(name) && !optional.includes(name)))
			throw new WorkError("input");
		const descriptor = Object.getOwnPropertyDescriptor(raw, name);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
			throw new WorkError("input");
		result[name] = descriptor.value;
	}
	if (required.some((name) => !Object.hasOwn(result, name))) throw new WorkError("input");
	return Object.freeze(result);
}

/** Snapshot an ordinary array of checked values; never invoke caller getters or Proxy traps. */
export function list<T>(
	raw: unknown,
	check: (value: unknown) => T,
	maximum?: number,
): readonly T[] {
	if (types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype)
		throw new WorkError("input");
	const length = integer(Object.getOwnPropertyDescriptor(raw, "length")?.value, 0, maximum);
	if (Reflect.ownKeys(raw).length !== length + 1) throw new WorkError("input");
	const copy: T[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
		if (!descriptor?.enumerable || !("value" in descriptor)) throw new WorkError("input");
		copy.push(check(descriptor.value));
	}
	return Object.freeze(copy);
}

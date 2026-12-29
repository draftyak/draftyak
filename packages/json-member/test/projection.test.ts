import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import {
	HOST_JSON_MEMBER_MAX_ENTITY_BYTES,
	HOST_JSON_MEMBER_MAX_ERROR_BYTES,
	type HostFetchParams,
	HostHeaders,
} from "@draftyak/protocol/host-channel";
import type { BlobRef } from "@draftyak/protocol/normalized-change";
import { Ulid } from "@draftyak/protocol/scalars";
import { describe, expect, it, vi } from "vitest";
import {
	admitJsonMemberFetch,
	createJsonMemberDecoder,
	createJsonMemberErrorBody,
	JsonMemberRefusal,
	type JsonMemberRefusalCode,
	type JsonMemberRequest,
	type JsonMemberWriter,
	writeJsonMember,
} from "../src/index.ts";

let nextId = 1;
function newId(): string {
	return Ulid.parse((nextId++).toString(16).toUpperCase().padStart(26, "0"));
}

const vectors = JSON.parse(
	readFileSync(
		new URL("../../../spec/vectors/host-channel/decoded-member.json", import.meta.url),
		"utf8",
	),
) as { requests: { id: string; params: Record<string, unknown>; valid: boolean }[] };

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const live = (): AbortSignal => new AbortController().signal;

/** A view of `length` alphabet bytes whose memory was then transferred away. */
function detached(length: number): Uint8Array {
	const memory = new ArrayBuffer(length + 2);
	const chunk = new Uint8Array(memory, 1, length).fill(0x41);
	memory.transfer();
	return chunk;
}

function refusal(run: () => unknown): JsonMemberRefusal | undefined {
	try {
		run();
	} catch (error) {
		if (error instanceof JsonMemberRefusal) return error;
		throw error;
	}
	return undefined;
}

async function settled(work: Promise<unknown>): Promise<JsonMemberRefusal | undefined> {
	try {
		await work;
	} catch (error) {
		if (error instanceof JsonMemberRefusal) return error;
		throw error;
	}
	return undefined;
}

interface Source extends AsyncIterable<Uint8Array> {
	readonly opened: number;
	readonly returned: number;
}

/** An entity that hands out `chunks`, logging each read; `before` may hold a read back. */
function source(
	chunks: readonly unknown[],
	options: { readonly log?: string[]; readonly before?: () => Promise<void> } = {},
): Source {
	let opened = 0;
	let returned = 0;
	return {
		get opened() {
			return opened;
		},
		get returned() {
			return returned;
		},
		[Symbol.asyncIterator]() {
			opened++;
			let index = 0;
			return {
				async next(): Promise<IteratorResult<Uint8Array>> {
					await options.before?.();
					options.log?.push("read");
					if (index >= chunks.length) return { done: true, value: undefined };
					return { done: false, value: chunks[index++] as Uint8Array };
				},
				async return(): Promise<IteratorResult<Uint8Array>> {
					returned++;
					return { done: true, value: undefined };
				},
			};
		},
	};
}

interface Overrides {
	readonly write?: JsonMemberWriter["write"];
	readonly commit?: JsonMemberWriter["commit"];
	readonly abort?: JsonMemberWriter["abort"];
}

/** A writer that logs every call into `log`; overrides decide each call's outcome. */
function recorder(
	overrides: Overrides = {},
	log: string[] = [],
	ref: string = newId(),
): { writer: JsonMemberWriter; log: string[]; signals: AbortSignal[] } {
	const signals: AbortSignal[] = [];
	const writer: JsonMemberWriter = {
		write: (bytes, signal) => {
			log.push(`write:${hex(bytes)}`);
			signals.push(signal);
			return overrides.write ? overrides.write(bytes, signal) : Promise.resolve();
		},
		commit: (signal, ...heard) => {
			log.push("commit");
			signals.push(signal);
			return overrides.commit ? overrides.commit(signal, ...heard) : Promise.resolve({ ref });
		},
		abort: () => {
			log.push("abort");
			return overrides.abort ? overrides.abort() : Promise.resolve();
		},
	};
	return { writer, log, signals };
}

const channelRead = (params: unknown): JsonMemberRequest => ({
	pluginKind: "channel",
	requestClass: "read",
	params,
});
const DECODED_GET = {
	method: "GET",
	url: "https://mail.example.invalid/message",
	headers: [],
	saveAs: { kind: "base64url-json-member", member: "data" },
};
/** Valid params with every field in use; the permit is present but undefined. */
const FILLED = {
	...DECODED_GET,
	headers: [["accept", "application/json"]],
	body: { base64: "Zg" },
	sendTicket: { id: "DYTEST" },
	stream: false,
	lookupPermit: undefined,
} satisfies Record<keyof HostFetchParams, unknown>;
/** Every part of FILLED that the schema reads: all but the opaque ticket. */
const SCHEMA_PARTS = [
	"method",
	"url",
	"headers",
	"headers.0",
	"headers.0.1",
	"body",
	"body.base64",
	"saveAs",
	"saveAs.kind",
	"saveAs.member",
	"stream",
	"lookupPermit",
];

/** A copy of FILLED whose property at `part` is redefined from the value it had. */
function redefine(part: string, define: (value: unknown) => PropertyDescriptor): unknown {
	const params: Record<string, unknown> = structuredClone(FILLED);
	const names = part.split(".");
	const last = names.pop() ?? "";
	let holder = params;
	for (const name of names) holder = holder[name] as Record<string, unknown>;
	Object.defineProperty(holder, last, { enumerable: true, ...define(holder[last]) });
	return params;
}

/** A proxy for `value` that calls `ran` on every operation: each looks its trap up first. */
function observed(value: unknown, ran: () => void): object {
	return new Proxy(Object(value) as object, new Proxy({}, { get: () => ran() }));
}

describe("what the writer hears about the message", () => {
	const entity = '{"id":"m-1","labelIds":["SENT"],"raw":"Zg"}';
	async function heard(asked?: string, json = entity): Promise<unknown[]> {
		const commit = vi.fn(async (..._heard: unknown[]) => ({ ref: newId() }));
		await writeJsonMember(
			createJsonMemberDecoder("raw"),
			source([text(json)]),
			recorder({ commit }).writer,
			live(),
			asked,
		);
		const [, ...others] = commit.mock.calls[0] ?? [];
		return others;
	}

	it("is what the answer says about the very message that was asked for", async () => {
		expect(await heard("m-1")).toEqual([{ id: "m-1", labelIds: ["SENT"] }]);
	});

	it("is nothing when another message answers, or when the request named none", async () => {
		expect(await heard("m-2")).toEqual([]);
		expect(await heard()).toEqual([]);
		expect(await heard("m-1", '{"id":"m-1","raw":"Zg"}')).toEqual([]);
	});
});

describe("admitting a decoded-member fetch", () => {
	it.each(vectors.requests)("$id: admits only a valid decoded-member GET", ({ params, valid }) => {
		const { saveAs } = params;
		if (valid && typeof saveAs === "object" && saveAs !== null)
			expect(admitJsonMemberFetch(channelRead(params))).toBe((saveAs as { member: string }).member);
		else
			expect(refusal(() => admitJsonMemberFetch(channelRead(params)))).toMatchObject({
				code: "REQUEST_INVALID",
				hostError: "BAD_REQUEST",
			});
	});

	it("refuses every other method, stream mode and plain request as BAD_REQUEST", () => {
		expect(admitJsonMemberFetch(channelRead(DECODED_GET))).toBe("data");
		expect(admitJsonMemberFetch(channelRead({ ...DECODED_GET, stream: false }))).toBe("data");
		const { saveAs: _saveAs, ...plain } = DECODED_GET;
		for (const params of [
			...["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((method) => ({
				...DECODED_GET,
				method,
			})),
			{ ...DECODED_GET, stream: true },
			{ ...DECODED_GET, saveAs: "blob" },
			plain,
			{ ...DECODED_GET, extra: 1 },
			null,
			"GET",
		])
			expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it("denies tool and provider plugins, other request classes and lookup permits", () => {
		const denied = (request: object): void => {
			expect(refusal(() => admitJsonMemberFetch(request as JsonMemberRequest))).toMatchObject({
				code: "REQUEST_DENIED",
				hostError: "DENIED",
			});
		};
		for (const pluginKind of ["tool", "ai-provider", "CHANNEL", undefined])
			denied({ pluginKind, requestClass: "read", params: DECODED_GET });
		for (const requestClass of ["organize", "send", "hub-only", "READ", undefined])
			denied({ pluginKind: "channel", requestClass, params: DECODED_GET });
		denied({ requestClass: "read", params: DECODED_GET });
		denied(
			channelRead({ ...DECODED_GET, lookupPermit: Buffer.alloc(32, 7).toString("base64url") }),
		);
		denied(
			Object.assign(Object.create({ pluginKind: "channel" }) as object, {
				requestClass: "read",
				params: DECODED_GET,
			}),
		);
	});

	it("reads only own enumerable data fields of a plain request", () => {
		const facts = { pluginKind: "channel", requestClass: "read" };
		for (const request of [
			null,
			"request",
			Object.defineProperty({ ...facts }, "params", { get: () => DECODED_GET, enumerable: true }),
			Object.defineProperty({ ...facts }, "params", { value: DECODED_GET, enumerable: false }),
			Object.defineProperty({ requestClass: "read", params: DECODED_GET }, "pluginKind", {
				get: () => "channel",
				enumerable: true,
			}),
			new Proxy(channelRead(DECODED_GET), {}),
		])
			expect(refusal(() => admitJsonMemberFetch(request as JsonMemberRequest))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it.each([...SCHEMA_PARTS, "sendTicket"])(
		"refuses a getter at params.%s without running it",
		(part) => {
			let reads = 0;
			const answering = redefine(part, (value) => ({
				get: () => {
					reads++;
					return value;
				},
			}));
			const throwing = redefine(part, () => ({
				get: () => {
					reads++;
					throw new Error("DYTEST getter");
				},
			}));
			expect(admitJsonMemberFetch(channelRead(FILLED))).toBe("data");
			for (const params of [answering, throwing])
				expect(refusal(() => admitJsonMemberFetch(channelRead(params)))).toMatchObject({
					code: "REQUEST_INVALID",
					hostError: "BAD_REQUEST",
				});
			expect(reads).toBe(0);
		},
	);

	it.each(SCHEMA_PARTS)("refuses a proxy at params.%s without running its traps", (part) => {
		let traps = 0;
		const params = redefine(part, (value) => ({ value: observed(value, () => void traps++) }));
		expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe("REQUEST_INVALID");
		expect(traps).toBe(0);
	});

	it("refuses params that are a proxy, and a revoked proxy inside them", () => {
		let traps = 0;
		const params = observed(FILLED, () => void traps++);
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		for (const candidate of [params, revoked.proxy, { ...DECODED_GET, headers: revoked.proxy }])
			expect(refusal(() => admitJsonMemberFetch(channelRead(candidate)))?.code).toBe(
				"REQUEST_INVALID",
			);
		expect(traps).toBe(0);
	});

	it("refuses a function without reading it", () => {
		let reads = 0;
		const count = (): void => void reads++;
		const measured = Object.defineProperty(() => {}, "length", { get: count });
		for (const url of [observed(() => {}, count), measured])
			expect(refusal(() => admitJsonMemberFetch(channelRead({ ...DECODED_GET, url })))?.code).toBe(
				"REQUEST_INVALID",
			);
		expect(reads).toBe(0);
	});

	it("refuses a function that carries the fields of a valid object", () => {
		const carrying = (fields: object): object => {
			const bare: object = () => {};
			// Its own `length` and `name` are hidden fields, which another rule would refuse.
			for (const name of Object.getOwnPropertyNames(bare)) Reflect.deleteProperty(bare, name);
			return Object.assign(Object.setPrototypeOf(bare, null) as object, fields);
		};
		for (const params of [
			carrying(DECODED_GET),
			{ ...DECODED_GET, saveAs: carrying(DECODED_GET.saveAs) },
			{ ...DECODED_GET, body: carrying(FILLED.body) },
		])
			expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it("refuses an inherited, hidden or symbol-keyed field instead of leaving it out", () => {
		const { url, ...noUrl } = DECODED_GET;
		const { kind, member } = DECODED_GET.saveAs;
		const inheriting = (fields: object, own: object): object =>
			Object.assign(Object.create(fields) as object, own);
		const hiding = (own: object, name: string, value: unknown): object =>
			Object.defineProperty({ ...own }, name, { value, enumerable: false });
		const marked = { [Symbol("extra")]: 1 };
		for (const params of [
			inheriting({ url }, noUrl),
			inheriting({ stream: true }, DECODED_GET),
			inheriting({ lookupPermit: Buffer.alloc(32, 7).toString("base64url") }, DECODED_GET),
			hiding(noUrl, "url", url),
			hiding(DECODED_GET, "stream", true),
			hiding(DECODED_GET, "extra", 1),
			{ ...DECODED_GET, ...marked },
			{ ...DECODED_GET, saveAs: inheriting({ member }, { kind }) },
			{ ...DECODED_GET, saveAs: hiding({ kind }, "member", member) },
			{ ...DECODED_GET, saveAs: { kind, member, ...marked } },
			{ ...DECODED_GET, headers: Object.setPrototypeOf([], null) },
			{ ...DECODED_GET, headers: Object.assign([], { extra: 1 }) },
			{ ...DECODED_GET, headers: Object.assign([], marked) },
			{ ...DECODED_GET, headers: new Array(1) },
		])
			expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it("refuses an own field named __proto__ instead of inheriting from it", () => {
		const { saveAs, ...rest } = DECODED_GET;
		const params: unknown = JSON.parse(
			`{"__proto__":${JSON.stringify({ saveAs })},${JSON.stringify(rest).slice(1)}`,
		);
		expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe("REQUEST_INVALID");
	});

	it("refuses a value on which the schema itself throws", () => {
		for (const url of [
			// Its length check compares this length with a number.
			JSON.parse('{"length":{"toString":1}}') as unknown,
			// Its message names a rejected object by its constructor, and a symbol has no such text.
			{ constructor: { name: Symbol("DYTEST") } },
		])
			expect(refusal(() => admitJsonMemberFetch(channelRead({ ...DECODED_GET, url })))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it("refuses params that contain themselves", () => {
		const params: Record<string, unknown> = { ...DECODED_GET };
		params.body = params;
		const headers: unknown[] = [];
		headers.push(headers);
		for (const candidate of [params, { ...DECODED_GET, headers }])
			expect(refusal(() => admitJsonMemberFetch(channelRead(candidate)))?.code).toBe(
				"REQUEST_INVALID",
			);
	});

	it.each<[string, unknown, number]>([
		["a ninth field", Object.fromEntries(Array.from("abcdefghi", (name) => [name, 1])), 0],
		["a 65th list item", Array.from({ length: 65 }, () => 1), 0],
		["a fourth level", { a: { b: { c: { d: 1 } } } }, 3],
	])("stops the copy at %s", (_limit, params, copied) => {
		const descriptors = vi.spyOn(Object, "getOwnPropertyDescriptor");
		let refused: JsonMemberRefusal | undefined;
		let reads: number;
		try {
			refused = refusal(() => admitJsonMemberFetch(channelRead(params)));
			reads = descriptors.mock.calls.length;
		} finally {
			descriptors.mockRestore();
		}
		expect(refused?.code).toBe("REQUEST_INVALID");
		// The first read is of the request's own `params`.
		expect(reads).toBe(1 + copied);
	});

	it("admits frozen or prototype-free params and as many headers as the contract allows", () => {
		const headers = Array.from({ length: 64 }, (_, index) => [`x-dytest-${index}`, "value"]);
		const params = Object.freeze({ ...DECODED_GET, headers });
		for (const plain of [params, Object.assign(Object.create(null), params)])
			expect(admitJsonMemberFetch(channelRead(plain))).toBe("data");
		headers.push(["x-dytest-64", "value"]);
		expect(HostHeaders.safeParse(headers).success).toBe(false);
		expect(refusal(() => admitJsonMemberFetch(channelRead(params)))?.code).toBe("REQUEST_INVALID");
	});

	it("passes an opaque send ticket on unopened", () => {
		let traps = 0;
		const ticket = { id: "DYTEST", nested: [[[[observed({}, () => void traps++)]]]] };
		expect(admitJsonMemberFetch(channelRead({ ...DECODED_GET, sendTicket: ticket }))).toBe("data");
		expect(traps).toBe(0);
	});
});

describe("writing a decoded member", () => {
	it("stages decoded bytes as they arrive and commits only after the whole document validated", async () => {
		const ref = newId();
		const { writer, log, signals } = recorder({}, [], ref);
		const signal = live();
		const entity = text('{"raw":"Zm9vYmFy","after":[1,{"k":"v"}]}');
		const chunks = [entity.subarray(0, 12), entity.subarray(12, 20), entity.subarray(20)];
		const result = await writeJsonMember(
			createJsonMemberDecoder("raw"),
			source(chunks, { log }),
			writer,
			signal,
		);
		expect(result).toEqual({ ref });
		expect(Object.isFrozen(result)).toBe(true);
		expect(log).toEqual(["read", "write:666f6f", "read", "write:626172", "read", "read", "commit"]);
		expect(signals.every((seen) => seen === signal)).toBe(true);
	});

	it("commits an empty member and accepts a Node stream as the entity", async () => {
		const { writer, log } = recorder();
		const entity = Readable.from([Buffer.from('{"data":'), Buffer.from('""}')]);
		const result = await writeJsonMember(createJsonMemberDecoder("data"), entity, writer, live());
		expect(result.ref).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
		expect(log).toEqual(["commit"]);
	});

	it("aborts staged bytes and never commits when the document fails after the member", async () => {
		for (const [tail, code] of [
			[',"raw":"Zg"}', "DUPLICATE_KEY"],
			[',"x":tru}', "JSON_INVALID"],
			[',"x":1', "JSON_INVALID"],
			["]", "JSON_INVALID"],
			[',"x":"\\ud800"}', "JSON_INVALID"],
		] as const) {
			const { writer, log } = recorder();
			const entity = source([text('{"raw":"Zm9v"'), text(tail)]);
			const error = await settled(
				writeJsonMember(createJsonMemberDecoder("raw"), entity, writer, live()),
			);
			expect(error).toMatchObject({ code, hostError: "BAD_REQUEST" });
			expect(log).toEqual(["write:666f6f", "abort"]);
			await tick();
			expect(entity.returned).toBe(1);
		}
	});

	it("refuses a decoded byte past its bound before staging it", async () => {
		const { writer, log } = recorder();
		const error = await settled(
			writeJsonMember(
				createJsonMemberDecoder("raw", { decodedBytes: 2 }),
				source([text('{"raw":"Zm9v"}')]),
				writer,
				live(),
			),
		);
		expect(error).toMatchObject({ code: "DECODED_TOO_LARGE", hostError: "TOO_LARGE" });
		expect(log).toEqual(["abort"]);
	});

	it("reports the decoder's own refusal when the transport stopped because of it", async () => {
		const decoder = createJsonMemberDecoder("raw", { compressedEntityBytes: 4 });
		const { writer, log } = recorder();
		const entity: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					decoder.countCompressed(5);
					return { done: false, value: text("{") };
				},
			}),
		};
		const error = await settled(writeJsonMember(decoder, entity, writer, live()));
		expect(error).toMatchObject({ code: "COMPRESSED_TOO_LARGE", hostError: "TOO_LARGE" });
		expect(log).toEqual(["abort"]);
	});

	it("refuses a failing or malformed entity as ENTITY_FAILED, without its details", async () => {
		const failing = (next: () => unknown): AsyncIterable<Uint8Array> =>
			({ [Symbol.asyncIterator]: () => ({ next }) }) as unknown as AsyncIterable<Uint8Array>;
		for (const entity of [
			{
				[Symbol.asyncIterator]: () => {
					throw new Error("DYTEST open failed");
				},
			},
			failing(() => Promise.reject(new Error("DYTEST reset"))),
			failing(() => {
				throw new Error("DYTEST sync");
			}),
			failing(async () => null),
			source(['{"raw":"Zg"}']),
			source([new ArrayBuffer(1)]),
			null,
			{},
		]) {
			const { writer, log } = recorder();
			const error = await settled(
				writeJsonMember(
					createJsonMemberDecoder("raw"),
					entity as AsyncIterable<Uint8Array>,
					writer,
					live(),
				),
			);
			expect(error).toMatchObject({ code: "ENTITY_FAILED", hostError: "DENIED" });
			expect(`${String(error)} ${error?.stack ?? ""}`).not.toContain("DYTEST");
			expect(log).toEqual(["abort"]);
		}
	});

	it("refuses a detached chunk inside the member instead of committing without it", async () => {
		const { writer, log } = recorder();
		const error = await settled(
			writeJsonMember(
				createJsonMemberDecoder("raw"),
				source([text('{"raw":"Zm9v'), detached(4), text('Zm9v"}')]),
				writer,
				live(),
			),
		);
		expect(error).toMatchObject({ code: "ENTITY_FAILED", hostError: "DENIED" });
		expect(log).toEqual(["write:666f6f", "abort"]);
	});

	it("refuses a storage failure or a malformed reference as STORAGE_FAILED and aborts", async () => {
		for (const overrides of [
			{ write: () => Promise.reject(new Error("DYTEST disk full")) },
			{
				write: () => {
					throw new Error("DYTEST sync");
				},
			},
			{ commit: () => Promise.reject(new Error("DYTEST quota")) },
			{ commit: async () => ({ ref: "not-a-ulid" }) },
			{ commit: async () => ({ ref: newId(), extra: 1 }) as BlobRef },
			{ commit: async () => newId() as unknown as BlobRef },
			{ commit: async () => undefined as unknown as BlobRef },
		] satisfies Overrides[]) {
			const { writer, log } = recorder(overrides);
			const error = await settled(
				writeJsonMember(
					createJsonMemberDecoder("raw"),
					source([text('{"raw":"Zg"}')]),
					writer,
					live(),
				),
			);
			expect(error).toMatchObject({ code: "STORAGE_FAILED", hostError: "DENIED" });
			expect(`${String(error)} ${error?.stack ?? ""}`).not.toContain("DYTEST");
			expect(log.at(-1)).toBe("abort");
			expect(log.filter((entry) => entry === "abort")).toHaveLength(1);
		}
	});

	it("refuses a writer without callable methods before opening the entity", async () => {
		const { writer } = recorder();
		for (const candidate of [
			null,
			undefined,
			"writer",
			{},
			{ ...writer, abort: undefined },
			{ ...writer, commit: "commit" },
			new Proxy(writer, {}),
		]) {
			const entity = source([text('{"raw":"Zg"}')]);
			const error = await settled(
				writeJsonMember(
					createJsonMemberDecoder("raw"),
					entity,
					candidate as JsonMemberWriter,
					live(),
				),
			);
			expect(error?.code).toBe("STORAGE_FAILED");
			expect(entity.opened).toBe(0);
		}
	});

	it("calls the writer methods it captured at the start", async () => {
		const { writer, log } = recorder();
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = writeJsonMember(
			createJsonMemberDecoder("raw"),
			source([text('{"raw":"Zg"}')], { before: () => gate }),
			writer,
			live(),
		);
		Object.assign(writer, {
			write: () => Promise.reject(new Error("replaced")),
			commit: () => Promise.reject(new Error("replaced")),
		});
		release();
		await expect(pending).resolves.toEqual({ ref: expect.any(String) });
		expect(log).toEqual(["write:66", "commit"]);
	});

	it("refuses at once when the signal already fired, before opening the entity", async () => {
		const controller = new AbortController();
		controller.abort();
		const { writer, log } = recorder();
		const entity = source([text('{"raw":"Zg"}')]);
		const error = await settled(
			writeJsonMember(createJsonMemberDecoder("raw"), entity, writer, controller.signal),
		);
		expect(error).toMatchObject({ code: "ABORTED", hostError: "DENIED" });
		expect(entity.opened).toBe(0);
		expect(log).toEqual(["abort"]);
	});

	it("stops waiting on the entity when the signal fires, and closes it", async () => {
		const controller = new AbortController();
		const { writer, log } = recorder();
		const entity = source([text('{"raw":"Zg"}')], { before: () => new Promise<void>(() => {}) });
		const pending = writeJsonMember(
			createJsonMemberDecoder("raw"),
			entity,
			writer,
			controller.signal,
		);
		await tick();
		controller.abort();
		expect((await settled(pending))?.code).toBe("ABORTED");
		expect(log).toEqual(["abort"]);
		await tick();
		expect(entity.returned).toBe(1);
	});

	it("stops waiting on storage when the signal fires", async () => {
		const controller = new AbortController();
		const { writer, log } = recorder({ write: () => new Promise<void>(() => {}) });
		const pending = writeJsonMember(
			createJsonMemberDecoder("raw"),
			source([text('{"raw":"Zg"}')]),
			writer,
			controller.signal,
		);
		await tick();
		controller.abort();
		expect((await settled(pending))?.code).toBe("ABORTED");
		expect(log).toEqual(["write:66", "abort"]);
	});

	it("discards a commit that finished after the signal fired", async () => {
		const controller = new AbortController();
		const { writer, log } = recorder({
			commit: async () => {
				controller.abort();
				return { ref: newId() };
			},
		});
		const error = await settled(
			writeJsonMember(
				createJsonMemberDecoder("raw"),
				source([text('{"raw":"Zg"}')]),
				writer,
				controller.signal,
			),
		);
		expect(error?.code).toBe("ABORTED");
		expect(log).toEqual(["write:66", "commit", "abort"]);
	});

	it("reports the refusal even when cleanup itself fails", async () => {
		const { writer, log } = recorder({ abort: () => Promise.reject(new Error("DYTEST cleanup")) });
		let sent = false;
		const entity = {
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					if (sent) return { done: true, value: undefined };
					sent = true;
					return { done: false, value: text('{"raw":"Zg",') };
				},
				get return(): never {
					throw new Error("DYTEST return");
				},
			}),
		} as unknown as AsyncIterable<Uint8Array>;
		const error = await settled(
			writeJsonMember(createJsonMemberDecoder("raw"), entity, writer, live()),
		);
		expect(error?.code).toBe("JSON_INVALID");
		expect(log).toEqual(["write:66", "abort"]);
		const throwing = recorder({
			abort: () => {
				throw new Error("DYTEST sync cleanup");
			},
		});
		const second = await settled(
			writeJsonMember(
				createJsonMemberDecoder("raw"),
				source([text("[]")]),
				throwing.writer,
				live(),
			),
		);
		expect(second?.code).toBe("JSON_INVALID");
	});
});

describe("non-2xx error bodies", () => {
	const bytes = Uint8Array.from({ length: HOST_JSON_MEMBER_MAX_ERROR_BYTES }, (_, index) => index);

	it("returns up to 65,536 bytes inline and refuses one more instead of cutting it", () => {
		const body = createJsonMemberErrorBody();
		body.push(bytes.subarray(0, 1000));
		body.push(new Uint8Array(0));
		body.push(Buffer.from(bytes.subarray(1000)));
		expect(hex(body.end())).toBe(hex(bytes));
		const over = createJsonMemberErrorBody();
		over.push(bytes);
		const refused = refusal(() => over.push(new Uint8Array(1)));
		expect(refused).toMatchObject({ code: "ERROR_BODY_TOO_LARGE", hostError: "TOO_LARGE" });
		expect(refusal(() => over.end())).toBe(refused);
		const single = createJsonMemberErrorBody();
		expect(
			refusal(() => single.push(new Uint8Array(HOST_JSON_MEMBER_MAX_ERROR_BYTES + 1)))?.code,
		).toBe("ERROR_BODY_TOO_LARGE");
		expect(createJsonMemberErrorBody().end()).toEqual(new Uint8Array(0));
	});

	it("copies each chunk as it arrives", () => {
		const body = createJsonMemberErrorBody();
		const chunk = text('{"error":"DYTEST"}');
		body.push(chunk);
		chunk.fill(0x20);
		expect(Buffer.from(body.end()).toString()).toBe('{"error":"DYTEST"}');
	});

	it("copies a Buffer or a view instead of keeping memory the transport reuses", () => {
		const body = createJsonMemberErrorBody();
		const read = Buffer.from('{"error":"DYTEST buffer"}');
		const larger = text('xx,"part":"DYTEST view"}yy');
		body.push(read);
		body.push(larger.subarray(2, larger.byteLength - 2));
		read.fill(0x2a);
		larger.fill(0x2a);
		expect(Buffer.from(body.end()).toString()).toBe(
			'{"error":"DYTEST buffer"},"part":"DYTEST view"}',
		);
	});

	it("counts compressed bytes independently, up to its limit", () => {
		const body = createJsonMemberErrorBody();
		body.countCompressed(HOST_JSON_MEMBER_MAX_ENTITY_BYTES);
		body.push(bytes);
		expect(refusal(() => body.countCompressed(1))).toMatchObject({
			code: "COMPRESSED_TOO_LARGE",
			hostError: "TOO_LARGE",
		});
		const lowered = createJsonMemberErrorBody({ compressedEntityBytes: 10 });
		lowered.countCompressed(10);
		expect(refusal(() => lowered.countCompressed(1))?.code).toBe("COMPRESSED_TOO_LARGE");
		for (const count of [-1, 0.5, Number.NaN, "1"])
			expect(
				refusal(() => createJsonMemberErrorBody().countCompressed(count as number))?.code,
			).toBe("ENTITY_FAILED");
		expect(() =>
			createJsonMemberErrorBody({ compressedEntityBytes: HOST_JSON_MEMBER_MAX_ENTITY_BYTES + 1 }),
		).toThrow(RangeError);
		const routeLimits = { compressedEntityBytes: 10, decodedBytes: 5 };
		const shared = createJsonMemberErrorBody(routeLimits);
		shared.countCompressed(10);
		expect(refusal(() => shared.countCompressed(1))?.code).toBe("COMPRESSED_TOO_LARGE");
		class Getter {
			get compressedEntityBytes(): number {
				return 10;
			}
		}
		for (const limits of [
			Object.create({ compressedEntityBytes: 10 }),
			new Getter(),
			{ compressedBytes: 10 },
		] as unknown[])
			expect(() => createJsonMemberErrorBody(limits as { compressedEntityBytes?: number })).toThrow(
				RangeError,
			);
	});

	it("lowers its bound to a stricter entity limit in the limits it shares with the decoder", () => {
		const routeLimits = {
			compressedEntityBytes: 1000,
			decompressedEntityBytes: 10,
			decodedBytes: 5,
		};
		const entity = text('{"raw":"Zg"}');
		expect(refusal(() => createJsonMemberDecoder("raw", routeLimits).push(entity))?.code).toBe(
			"ENTITY_TOO_LARGE",
		);
		const exact = createJsonMemberErrorBody(routeLimits);
		exact.push(entity.subarray(0, 4));
		exact.push(entity.subarray(4, 10));
		expect(hex(exact.end())).toBe(hex(entity.subarray(0, 10)));
		const whole = createJsonMemberErrorBody(routeLimits);
		expect(refusal(() => whole.push(entity))).toMatchObject({
			code: "ERROR_BODY_TOO_LARGE",
			hostError: "TOO_LARGE",
		});
		const split = createJsonMemberErrorBody(routeLimits);
		split.push(entity.subarray(0, 10));
		expect(refusal(() => split.push(entity.subarray(10, 11)))?.code).toBe("ERROR_BODY_TOO_LARGE");
		const none = createJsonMemberErrorBody({ decompressedEntityBytes: 0 });
		none.push(new Uint8Array(0));
		expect(refusal(() => none.push(new Uint8Array(1)))?.code).toBe("ERROR_BODY_TOO_LARGE");
		// A looser entity limit keeps the inline maximum.
		const looser = createJsonMemberErrorBody({
			decompressedEntityBytes: HOST_JSON_MEMBER_MAX_ERROR_BYTES + 1,
		});
		looser.push(bytes);
		expect(refusal(() => looser.push(new Uint8Array(1)))?.code).toBe("ERROR_BODY_TOO_LARGE");
		expect(() =>
			createJsonMemberErrorBody({ decompressedEntityBytes: HOST_JSON_MEMBER_MAX_ENTITY_BYTES + 1 }),
		).toThrow(RangeError);
	});

	it("refuses a chunk that is not a byte array or is detached, and any use after the end", () => {
		for (const chunk of [
			"error",
			[1],
			new ArrayBuffer(1),
			new Proxy(new Uint8Array(1), {}),
			detached(4),
			null,
		])
			expect(refusal(() => createJsonMemberErrorBody().push(chunk as Uint8Array))?.code).toBe(
				"ENTITY_FAILED",
			);
		const partial = createJsonMemberErrorBody();
		partial.push(text("x"));
		const refused = refusal(() => partial.push(detached(4)));
		expect(refused).toMatchObject({ code: "ENTITY_FAILED", hostError: "DENIED" });
		expect(refusal(() => partial.end())).toBe(refused);
		const body = createJsonMemberErrorBody();
		body.push(text("x"));
		body.end();
		expect(refusal(() => body.push(text("y")))?.code).toBe("ENTITY_FAILED");
		expect(refusal(() => body.end())?.code).toBe("ENTITY_FAILED");
	});
});

describe("refusal codes", () => {
	it("returns no reference and the same fixed refusal for every malformed document", async () => {
		const codes = new Set<JsonMemberRefusalCode>();
		for (const json of ['{"raw":1}', "{}", '{"raw":"Z"}', '{"raw":"Zg","raw":"Zg"}', "[]"]) {
			const { writer, log } = recorder();
			const error = await settled(
				writeJsonMember(createJsonMemberDecoder("raw"), source([text(json)]), writer, live()),
			);
			expect(error?.hostError).toBe("BAD_REQUEST");
			expect(log).not.toContain("commit");
			codes.add(error?.code as JsonMemberRefusalCode);
		}
		expect([...codes].sort()).toEqual([
			"DUPLICATE_KEY",
			"ENCODING_INVALID",
			"JSON_INVALID",
			"MEMBER_MISSING",
			"MEMBER_NOT_STRING",
		]);
	});
});

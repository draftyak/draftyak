import { readFileSync } from "node:fs";
import path from "node:path";
import { DEVICE_API_ERRORS } from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { jsonText } from "../scripts/json.ts";
import { syncSiwcSchema } from "../scripts/schema.ts";
import { syncSiwcVectors } from "../scripts/vectors.ts";
import {
	checkSiwcAuthorizationUrl,
	checkSiwcL2Error,
	checkSiwcL2ErrorBytes,
	checkSiwcL2Length,
	checkSiwcL2Request,
	checkSiwcL2RequestBytes,
	checkSiwcL2Response,
	checkSiwcL2ResponseBytes,
	parseSiwcAuthorizationBytes,
	SIWC_API_HOST,
	SIWC_API_ORIGIN,
	SIWC_CALLBACK,
	SIWC_FIXED_VALUES,
	SIWC_ISSUER,
	SIWC_ISSUER_HOST,
	SIWC_L2_ERRORS,
	SIWC_L2_ROUTES,
	SIWC_L2_SCHEMAS,
	SIWC_PLAN_SCOPE,
	SIWC_RESOURCE,
	SIWC_SCOPES,
	SIWC_WINDOW_MS,
	type SiwcAuthorization,
	SiwcL2Error,
	SiwcL2Refused,
	siwcL2Admission,
} from "../src/siwc-l2.ts";

type Value = Record<string, unknown>;
interface Case extends Value {
	id: string;
	action: string;
	valid: boolean;
}
const directory = path.resolve(import.meta.dirname, "../spec/vectors/siwc-l2");
const read = (name: string): Value =>
	JSON.parse(readFileSync(path.join(directory, name), "utf8")) as Value;
const routes = read("routes.json"),
	authorization = read("authorization.json"),
	codes = read("codes.json"),
	values = read("values.json");
const cases = [routes, authorization, codes].flatMap((file) => file.cases as Case[]);
const byId = (id: string): Case => {
	const found = cases.find((item) => item.id === id);
	if (found === undefined) throw Error(`missing vector ${id}`);
	return found;
};
const without = (value: Value, name: string): Value => {
	const { [name]: _, ...rest } = value;
	return rest;
};

// The received body: the bytes as given, or the value's JSON with legal whitespace after it.
function received(item: Case): Uint8Array | undefined {
	if (typeof item.receivedHex === "string") return Buffer.from(item.receivedHex, "hex");
	if (typeof item.padToBytes !== "number") return undefined;
	const json = Buffer.from(JSON.stringify(item.value));
	return Buffer.concat([json, Buffer.alloc(item.padToBytes - json.length, 32)]);
}
function evaluate(item: Case): boolean | string {
	const route = item.route as string;
	const bytes = received(item);
	switch (item.action) {
		case "admission":
			return siwcL2Admission(route, item.peer, item.binding);
		case "cap":
			return checkSiwcL2Length(
				route,
				item.direction as "request" | "response",
				item.length as number,
			);
		case "request":
			if (bytes !== undefined) return checkSiwcL2RequestBytes(route, bytes);
			if (item.present === false)
				return checkSiwcL2Request(route, undefined) && checkSiwcL2RequestBytes(route, undefined);
			return checkSiwcL2Request(route, item.value);
		case "response":
			return bytes === undefined
				? checkSiwcL2Response(route, item.value)
				: checkSiwcL2ResponseBytes(route, bytes);
		case "url":
			return checkSiwcAuthorizationUrl(item.value);
		case "schema":
			return SIWC_L2_SCHEMAS[item.schema as string]?.safeParse(item.value).success ?? false;
		case "error":
			return bytes === undefined
				? checkSiwcL2Error(item.value, item.status as number)
				: checkSiwcL2ErrorBytes(bytes, item.status as number);
		case "answer-for-op":
			try {
				parseSiwcAuthorizationBytes(item.opId as string, bytes as Uint8Array);
				return true;
			} catch (error) {
				if (error instanceof SiwcL2Refused) return false;
				throw error;
			}
		default:
			throw Error(`unhandled sign-in vector action ${item.action}`);
	}
}

describe("the sign-in call's vectors", () => {
	for (const item of cases)
		it(item.id, () => {
			if (item.action === "admission") {
				expect(item.valid).toBe(item.answer === "admit");
				expect(evaluate(item)).toBe(item.answer);
			} else expect(evaluate(item)).toBe(item.valid);
		});
});

describe("the sign-in call's tables", () => {
	it("hold one frozen route, as routes.json records it", () => {
		expect(SIWC_L2_ROUTES).toStrictEqual(routes.routes);
		expect(SIWC_L2_ROUTES).toHaveLength(1);
		expect(Object.isFrozen(SIWC_L2_ROUTES)).toBe(true);
		expect(Object.isFrozen(SIWC_L2_ROUTES[0])).toBe(true);
		const recorded = (routes.routes as Value[])[0] as Value;
		for (const changed of [
			{ ...recorded, role: "host:sms" },
			without(recorded, "role"),
			{ ...recorded, capability: "approve" },
			without(recorded, "capability"),
			without(recorded, "binding"),
			{ ...recorded, request: "SiwcAuthorization" },
			{ ...recorded, responseBytes: 16385 },
			{ ...recorded, method: "POST" },
		])
			expect(SIWC_L2_ROUTES).not.toStrictEqual([changed]);
	});
	it("hold the closed codes, frozen, without a transfer or device-API-only code", () => {
		expect(SIWC_L2_ERRORS).toStrictEqual(codes.codes);
		expect(Object.isFrozen(SIWC_L2_ERRORS)).toBe(true);
		expect(z.toJSONSchema(SiwcL2Error).properties?.code).toStrictEqual({
			type: "string",
			enum: Object.keys(codes.codes as Value),
		});
		expect(Object.keys(SIWC_L2_ERRORS)).not.toContain("TRANSFER_REFUSED");
		for (const [code, status] of Object.entries(SIWC_L2_ERRORS))
			if (code !== "PORT_IN_USE") expect(DEVICE_API_ERRORS[code], code).toBe(status);
		expect(Object.hasOwn(DEVICE_API_ERRORS, "PORT_IN_USE")).toBe(false);
		for (const code of Object.keys(DEVICE_API_ERRORS).filter((each) => !(each in SIWC_L2_ERRORS)))
			expect(checkSiwcL2Error({ code }, DEVICE_API_ERRORS[code] as number), code).toBe(false);
	});
	it("hold the fixed values, as values.json records them", () => {
		expect(SIWC_FIXED_VALUES).toStrictEqual(values.values);
		expect(Object.isFrozen(SIWC_FIXED_VALUES)).toBe(true);
		expect(Object.isFrozen(SIWC_SCOPES) && Object.isFrozen(SIWC_CALLBACK)).toBe(true);
		expect(SIWC_SCOPES).toContain(SIWC_PLAN_SCOPE);
		expect(new URL(SIWC_ISSUER).origin).toBe(SIWC_ISSUER);
		expect(new URL(SIWC_ISSUER).host).toBe(SIWC_ISSUER_HOST);
		expect(new URL(SIWC_API_ORIGIN).origin).toBe(SIWC_API_ORIGIN);
		expect(new URL(SIWC_API_ORIGIN).host).toBe(SIWC_API_HOST);
		expect(SIWC_RESOURCE.startsWith(`${SIWC_API_ORIGIN}/`)).toBe(true);
		expect(SIWC_WINDOW_MS).toBe(600_000);
		expect(SIWC_CALLBACK).toStrictEqual({ host: "127.0.0.1", port: 1455, path: "/auth/callback" });
	});
});

describe("the authorization answer", () => {
	const answer = byId("answer-first-sign-in").value as SiwcAuthorization;
	const bytes = Buffer.from(canonicalize(answer));
	it("parses for its own operation only, and a refusal never shows the URL", () => {
		expect(parseSiwcAuthorizationBytes(answer.id, bytes)).toStrictEqual(answer);
		const over = Buffer.concat([bytes, Buffer.alloc(16_385 - bytes.length, 32)]);
		for (const [opId, body] of [
			["01JAZ3W3B6Q8M2V0G5T9K4X7RF", bytes],
			[answer.id.toLowerCase(), bytes],
			[answer.id, over],
			[answer.id, Buffer.from(canonicalize(answer).slice(0, -1))],
			[answer.id, Buffer.from(byId("response-received-repeated-url").receivedHex as string, "hex")],
		] as const) {
			let thrown: unknown;
			try {
				parseSiwcAuthorizationBytes(opId, body);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(SiwcL2Refused);
			const message = String((thrown as Error).message);
			expect(message).toBe("sign-in authorization answer refused");
			for (const part of ["http", SIWC_ISSUER_HOST, "state-test", "client_id", answer.id])
				expect(message).not.toContain(part);
		}
	});
	it("never throws on hostile peers, bindings or byte views", () => {
		const fail = (): never => {
			throw Error("hostile");
		};
		const hostile = (target: object = {}): object =>
			new Proxy(target, {
				get: fail,
				has: fail,
				ownKeys: fail,
				getOwnPropertyDescriptor: fail,
				getPrototypeOf: fail,
			});
		// Even Array.isArray throws on a revoked Proxy.
		const revoked = (target: object = {}): object => {
			const { proxy, revoke } = Proxy.revocable(target, {});
			revoke();
			return proxy;
		};
		const admitted = byId("admission-approver");
		const peer = admitted.peer as Value,
			binding = admitted.binding as Value;
		expect(siwcL2Admission("authorization", peer, binding)).toBe("admit");
		const getterPeer: Value = { ...peer };
		Object.defineProperty(getterPeer, "known", { enumerable: true, get: fail });
		for (const value of [
			hostile(),
			hostile(peer),
			revoked(peer),
			getterPeer,
			{ ...peer, capabilities: hostile([]) },
			{ ...peer, capabilities: revoked([]) },
			null,
			[peer],
		])
			expect(siwcL2Admission("authorization", value, binding)).toBe("FORBIDDEN");
		const getterBinding: Value = { ...binding };
		Object.defineProperty(getterBinding, "approver", { enumerable: true, get: fail });
		for (const value of [
			hostile(),
			hostile(binding),
			revoked(binding),
			getterBinding,
			null,
			[binding],
		])
			expect(siwcL2Admission("authorization", peer, value)).toBe("NOT_FOUND");
		// A throw inside would change neither answer, so it is looked for by itself.
		const isArray = vi.spyOn(Array, "isArray");
		try {
			siwcL2Admission("authorization", { ...peer, capabilities: revoked([]) }, binding);
			siwcL2Admission("authorization", peer, revoked(binding));
			expect(isArray.mock.results.filter(({ type }) => type === "throw")).toEqual([]);
		} finally {
			isArray.mockRestore();
		}
		for (const view of [
			hostile(bytes),
			hostile(),
			{ byteLength: bytes.length },
			new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
			new Uint16Array(4),
		]) {
			expect(checkSiwcL2ResponseBytes("authorization", view as Uint8Array)).toBe(false);
			expect(checkSiwcL2ErrorBytes(view as Uint8Array, 409)).toBe(false);
			expect(checkSiwcL2RequestBytes("authorization", view as Uint8Array)).toBe(false);
		}
		// A view's own properties never stand in for its native extent.
		const lying = new Uint8Array(bytes);
		for (const name of ["byteLength", "byteOffset", "buffer", "length"])
			Object.defineProperty(lying, name, { get: fail });
		expect(checkSiwcL2ResponseBytes("authorization", lying)).toBe(true);
		expect(checkSiwcL2Response("authorization", hostile(answer))).toBe(false);
		expect(checkSiwcL2Error(hostile({ code: "STALE" }), 409)).toBe(false);
	});
	it("admits only plain peers and bindings, as the device API reads them", () => {
		const admitted = byId("admission-approver");
		const peer = admitted.peer as Value,
			binding = admitted.binding as Value;
		class Instance {
			constructor(value: Value) {
				Object.assign(this, value);
			}
		}
		// Each holds every member as own data, but as a class instance, or beside a hidden or a
		// symbol-keyed member.
		const unlike = (value: Value): unknown[] => [
			new Instance(value),
			Object.defineProperty({ ...value }, "extra", { value: true, enumerable: false }),
			{ ...value, [Symbol("extra")]: true },
		];
		for (const value of unlike(peer))
			expect(siwcL2Admission("authorization", value, binding)).toBe("FORBIDDEN");
		for (const value of unlike(binding))
			expect(siwcL2Admission("authorization", peer, value)).toBe("NOT_FOUND");
		// One member admission reads, hidden: only the enumerable check refuses it.
		const hide = (value: Value, name: string): Value =>
			Object.defineProperty({ ...value }, name, { enumerable: false });
		for (const name of Object.keys(peer))
			expect(siwcL2Admission("authorization", hide(peer, name), binding), name).toBe("FORBIDDEN");
		for (const name of Object.keys(binding))
			expect(siwcL2Admission("authorization", peer, hide(binding, name)), name).toBe("NOT_FOUND");
		const bare = (value: Value): Value => Object.assign(Object.create(null), value);
		expect(siwcL2Admission("authorization", bare(peer), bare(binding))).toBe("admit");
		expect(
			siwcL2Admission("authorization", Object.freeze({ ...peer }), Object.freeze({ ...binding })),
		).toBe("admit");
	});
	it("keeps the vector files as generated", () => {
		expect(syncSiwcVectors(true)).toEqual([]);
	});
});

describe("the sign-in call's JSON Schema", () => {
	const file = path.resolve(import.meta.dirname, "../spec/schemas/siwc-l2-v1.schema.json");
	it("keeps the schema file as generated", () => {
		expect(syncSiwcSchema(true)).toEqual([]);
	});
	it("names the file's own place in this package as its id", () => {
		const root = path.resolve(import.meta.dirname, "../../..");
		const { $id } = JSON.parse(readFileSync(file, "utf8")) as { $id: unknown };
		expect($id).toBe(`https://draftyak.com/${path.relative(root, file).replaceAll(path.sep, "/")}`);
	});
	it("states the authorization URL's rule, as the url cases record it", () => {
		const schema = JSON.parse(readFileSync(file, "utf8")) as { $defs: Record<string, Value> };
		const answer = schema.$defs["draftyak.siwc-l2.SiwcAuthorization"] as { properties: Value };
		const rule = answer.properties.authorizationUrl as Value;
		expect(rule.type).toBe("string");
		expect(typeof rule.pattern).toBe("string");
		expect(rule.maxLength).toBe(SIWC_FIXED_VALUES.authorizationUrlMax);
		const pattern = new RegExp(rule.pattern as string, "u");
		const urls = cases.filter((item) => item.action === "url");
		expect(urls.length).toBeGreaterThan(60);
		// A JSON Schema validator reads the pattern in Unicode mode and counts code points.
		for (const { value, valid } of urls) {
			const stated =
				typeof value === "string" &&
				[...value].length <= (rule.maxLength as number) &&
				pattern.test(value);
			expect(stated, JSON.stringify(value)).toBe(valid);
		}
	});
});

describe("the generated JSON files", () => {
	it("are laid out as Biome formats JSON here", () => {
		const long = (length: number): string => "b".repeat(length);
		// a's line fits in 100 columns with its comma and b's doesn't; g, the last, needs no comma.
		const value = {
			a: ["x", long(83)],
			b: ["x", long(84)],
			c: [{ d: 1 }, []],
			e: Array.from({ length: 20 }, (_, i) => 100 + i),
			f: 1e21,
			g: ["x", long(84)],
		};
		expect(jsonText(value).split("\n")).toEqual([
			"{",
			`  "a": ["x", "${long(83)}"],`,
			'  "b": [',
			'    "x",',
			`    "${long(84)}"`,
			"  ],",
			'  "c": [',
			"    {",
			'      "d": 1',
			"    },",
			"    []",
			"  ],",
			'  "e": [',
			`    ${Array.from({ length: 19 }, (_, i) => `${100 + i},`).join(" ")}`,
			"    119",
			"  ],",
			'  "f": 1e21,',
			`  "g": ["x", "${long(84)}"]`,
			"}",
			"",
		]);
	});
});

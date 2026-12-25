import { readFileSync } from "node:fs";
import path from "node:path";
import { type Schema, Validator } from "@cfworker/json-schema";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import { FLOW_ID } from "../scripts/vectors/oauth-relay.ts";
import {
	APP_TOKEN,
	flowView,
	tokensRequest,
	USER_TOKEN,
	valueCases,
} from "../scripts/vectors/slack-connect.ts";
import * as jcs from "../src/jcs.ts";
import * as slack from "../src/slack-connect.ts";
import { ENGINE_DEPENDENT, patterns } from "./vectors.ts";

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const validator = (schema: Parameters<typeof jsonSchemaOf>[0]): Validator =>
	new Validator(jsonSchemaOf(schema) as Schema, "2020-12", false);
const request = validator(slack.SlackFlowTokensRequest);
// The rule stated apart from the module: a prefix, then 1 to 1,024 visible ASCII characters.
const fits = (prefix: string, text: string): boolean =>
	text.startsWith(prefix) &&
	text.length > prefix.length &&
	text.length <= prefix.length + 1024 &&
	[...text].every((character) => character >= "!" && character <= "~");
const tokens = [
	["userToken", "xoxp-"],
	["appToken", "xapp-"],
] as const;

describe("a token", () => {
	it.each(tokens)(
		"%s takes every visible ASCII character after %s and no other",
		(field, prefix) => {
			const extra = [0x200b, 0x2028, 0x2029, 0x3002, 0xfeff, 0xff0f, 0xff24, 0x1f511];
			let taken = 0;
			for (const code of [...Array(0x180).keys(), ...extra]) {
				const character = String.fromCodePoint(code);
				const visible = code >= 0x21 && code <= 0x7e;
				if (visible) taken++;
				for (const rest of [character, `DYTEST${character}`, `${character}DYTEST`]) {
					const body = { ...tokensRequest(), [field]: `${prefix}${rest}` };
					const label = JSON.stringify(rest);
					expect(slack.checkSlackConnectRequest("tokens", body), label).toBe(visible);
					expect(slack.checkSlackConnectRequestBytes("tokens", json(body)), label).toBe(visible);
					expect(request.validate(body).valid, label).toBe(visible);
				}
			}
			expect(taken).toBe(94);
		},
	);

	it.each(tokens)("%s has one form in the check, the JSON Schema and the rule", (field, prefix) => {
		const taken = { true: 0, false: 0 };
		const body = fc.oneof(
			fc.string({ unit: "binary-ascii", maxLength: 8 }),
			fc.integer({ min: 1022, max: 1026 }).map((length) => "x".repeat(length)),
		);
		const start = fc.constantFrom(
			prefix,
			prefix,
			prefix,
			"xoxp-",
			"xapp-",
			"xoxb-",
			"xoxe.xoxp-",
			"",
		);
		fc.assert(
			fc.property(start, body, (first, rest) => {
				const text = `${first}${rest}`;
				const value = { ...tokensRequest(), [field]: text };
				const expected = fits(prefix, text);
				expect(slack.checkSlackConnectRequest("tokens", value), JSON.stringify(text)).toBe(
					expected,
				);
				expect(request.validate(value).valid, JSON.stringify(text)).toBe(expected);
				taken[`${expected}`]++;
			}),
			{ numRuns: 3000 },
		);
		expect(taken.true).toBeGreaterThan(300);
		expect(taken.false).toBeGreaterThan(300);
	});

	it("fits its cap at full length, and a larger body is refused before it is read", () => {
		const longest = (rest: string): string =>
			`{"flowId":"${FLOW_ID}","userToken":"xoxp-${rest.repeat(1024)}","appToken":"xapp-${rest.repeat(1024)}"}`;
		const quotes = Buffer.from(longest('\\"'));
		expect(quotes.length).toBeGreaterThan(4096);
		expect(slack.checkSlackConnectRequestBytes("tokens", quotes)).toBe(true);
		const escaped = Buffer.from(longest("\\u0078"));
		expect(slack.checkSlackConnectRequest("tokens", JSON.parse(escaped.toString()))).toBe(true);
		expect(slack.checkSlackConnectLength("tokens", "request", escaped.length)).toBe(false);
		expect(slack.checkSlackConnectRequestBytes("tokens", escaped)).toBe(false);
	});
});

describe("the exported JSON Schema", () => {
	it("agrees with every request and response value the vectors hold", () => {
		const response = validator(slack.SlackFlowView);
		let compared = 0;
		for (const vector of valueCases()) {
			// A schema can't count bytes: a value over its cap stays the route check's to refuse.
			if (!("value" in vector) || json(vector.value).length > 8192) continue;
			if ("padToBytes" in vector) continue;
			const schema = vector.action === "request" ? request : response;
			expect(schema.validate(vector.value).valid, vector.id).toBe(vector.valid);
			compared++;
		}
		expect(compared).toBeGreaterThan(100);
	});

	it("has a place for a token in the request alone", () => {
		const file = path.resolve(
			import.meta.dirname,
			"../../../spec/schemas/slack-connect-v1.schema.json",
		);
		const { $defs } = JSON.parse(readFileSync(file, "utf8")) as { $defs: Record<string, unknown> };
		expect(Object.keys($defs)).toEqual([
			"draftyak.slack-connect.SlackFlowTokensRequest",
			"draftyak.slack-connect.SlackFlowView",
		]);
		expect(JSON.stringify($defs["draftyak.slack-connect.SlackFlowView"])).not.toMatch(
			/"(?:user|app)Token"/,
		);
		for (const pattern of patterns($defs)) expect(pattern).not.toMatch(ENGINE_DEPENDENT);
	});
});

describe("refusals", () => {
	const SECRET = "DYTEST-canary-7f3a";
	const USER = `xoxp-${SECRET}`;
	const APP = `xapp-${SECRET}`;
	const refused: readonly unknown[] = [
		{ ...tokensRequest(), userToken: `${USER} ` },
		{ ...tokensRequest(), appToken: `${APP}\n` },
		{ flowId: FLOW_ID, userToken: APP, appToken: USER },
		{ flowId: FLOW_ID, userToken: [USER], appToken: { value: APP } },
		{ flowId: USER, userToken: USER, appToken: APP },
		{ flowId: FLOW_ID, userToken: USER },
		{ ...tokensRequest(), [USER]: APP },
		{ [USER]: 1, [APP]: 2 },
		[FLOW_ID, USER, APP],
		USER,
	];

	it("carry one fixed message and nothing that was submitted", () => {
		const attempts: (() => unknown)[] = [
			...refused.map((body) => () => slack.parseSlackConnectRequestBytes("tokens", json(body))),
			() => slack.parseSlackConnectRequestBytes("tokens", Buffer.from(`{"${USER}":1,"${USER}":2}`)),
			() => slack.parseSlackConnectRequestBytes("tokens", Buffer.from(`{"userToken":"${USER}`)),
			() => slack.parseSlackConnectRequestBytes("start" as "tokens", json(tokensRequest())),
			() => slack.parseSlackConnectResponseBytes("tokens", Buffer.from(`["${USER}","${APP}"]`)),
			() => slack.parseSlackConnectResponseBytes("start" as "tokens", json({ [USER]: APP })),
		];
		for (const attempt of attempts) {
			let error: unknown;
			try {
				attempt();
			} catch (thrown) {
				error = thrown;
			}
			if (!(error instanceof slack.SlackConnectRefused)) throw new Error("no fixed refusal");
			expect(error.message).toBe("Slack connect data refused");
			expect(error.cause).toBeUndefined();
			const own = Object.getOwnPropertyNames(error).map((key) => [
				key,
				(error as unknown as Record<string, unknown>)[key],
			]);
			expect(`${error}${error.stack}${JSON.stringify(own)}`).not.toContain(SECRET);
		}
	});

	it("come from the schema without what was sent, not even as a member's name", () => {
		const inherited = Object.create(
			{ [USER]: 1 },
			{
				flowId: { value: FLOW_ID, enumerable: true },
				userToken: { value: USER, enumerable: true },
				appToken: { value: APP, enumerable: true },
			},
		);
		for (const body of [...refused, inherited]) {
			const { error } = slack.SlackFlowTokensRequest.safeParse(body);
			expect(error).toBeDefined();
			expect(`${error}${error?.message}${JSON.stringify(error)}`).not.toContain(SECRET);
		}
	});

	it("answer false and never throw for hostile values", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const trap = (): never => {
			throw new Error(SECRET);
		};
		const proxy = new Proxy(tokensRequest(), {
			get: trap,
			ownKeys: trap,
			getPrototypeOf: trap,
		});
		const getter = Object.defineProperty({}, "userToken", { enumerable: true, get: trap });
		for (const value of [cyclic, proxy, getter, Object.create(Array.prototype), new Date(0), 1n])
			for (const route of ["tokens", "start"]) {
				expect(slack.checkSlackConnectRequest(route, value)).toBe(false);
				expect(slack.checkSlackConnectResponse(route, value)).toBe(false);
			}
	});

	it("check what a value's JSON holds, so tokens on a value that isn't plain data fail", () => {
		class Shown {
			toJSON(): unknown {
				return tokensRequest();
			}
		}
		const plain = tokensRequest();
		expect(slack.checkSlackConnectRequest("tokens", plain)).toBe(true);
		for (const value of [
			new Shown(),
			Object.assign(new Date(0), plain),
			Object.create(plain),
			Object.defineProperty({ ...plain }, "userToken", { enumerable: false }),
			{ ...plain, userToken: Object(USER_TOKEN) },
		])
			expect(slack.checkSlackConnectRequest("tokens", value)).toBe(false);
	});
});

describe("received bytes", () => {
	it("parse into the route's own values", () => {
		expect(slack.parseSlackConnectRequestBytes("tokens", json(tokensRequest()))).toEqual({
			flowId: FLOW_ID,
			userToken: USER_TOKEN,
			appToken: APP_TOKEN,
		});
		expect(slack.parseSlackConnectResponseBytes("tokens", json(flowView()))).toEqual(flowView());
		const view = slack.parseSlackConnectResponseBytes(
			"tokens",
			Buffer.from('{"__proto__":{"phase":"x"}}'),
		);
		expect(Object.getPrototypeOf(view)).toBe(Object.prototype);
		expect(Object.keys(view)).toEqual(["__proto__"]);
	});

	it("are read only through the received view's own extent", () => {
		const body = json(tokensRequest());
		const backing = new Uint8Array(body.length + 16).fill(0x7b);
		backing.set(body, 8);
		const view = backing.subarray(8, 8 + body.length);
		expect(slack.checkSlackConnectRequestBytes("tokens", view)).toBe(true);
		const copy = Uint8Array.from(body);
		for (const other of [
			JSON.stringify(tokensRequest()),
			copy.buffer,
			new DataView(copy.buffer),
			Array.from(copy),
			undefined,
			null,
		])
			expect(slack.checkSlackConnectRequestBytes("tokens", other as unknown as Uint8Array)).toBe(
				false,
			);
	});

	it("are copied to be read, and only that copy is cleared, also after a refusal", () => {
		const parse = vi.spyOn(jcs, "parseStrict");
		try {
			for (const [body, valid] of [
				[json(tokensRequest()), true],
				[json({ ...tokensRequest(), userToken: APP_TOKEN }), false],
				[Buffer.from(`{"userToken":"${USER_TOKEN}`), false],
				[Buffer.concat([json(tokensRequest()), Buffer.from([0xff])]), false],
			] as const) {
				const sent = Buffer.from(body);
				expect(slack.checkSlackConnectRequestBytes("tokens", body)).toBe(valid);
				expect(parse).toHaveBeenCalledOnce();
				const copy = parse.mock.lastCall?.[0];
				expect(copy).toEqual(new Uint8Array(sent.length));
				expect(body.equals(sent)).toBe(true);
				parse.mockClear();
			}
		} finally {
			parse.mockRestore();
		}
	});

	it("count only byte lengths of the known route and directions", () => {
		for (const length of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])
			expect(slack.checkSlackConnectLength("tokens", "request", length)).toBe(false);
		expect(slack.checkSlackConnectLength("tokens", "request", 0)).toBe(true);
		expect(slack.checkSlackConnectLength("start", "request", 0)).toBe(false);
		expect(slack.checkSlackConnectLength("tokens", "body" as "request", 0)).toBe(false);
	});
});

describe("the route", () => {
	it("is frozen and names only exported schemas", () => {
		expect(Object.isFrozen(slack.SLACK_CONNECT_ROUTES)).toBe(true);
		expect(Object.isFrozen(slack.SLACK_CONNECT_SCHEMAS)).toBe(true);
		for (const route of slack.SLACK_CONNECT_ROUTES) {
			expect(Object.isFrozen(route)).toBe(true);
			expect(Object.keys(slack.SLACK_CONNECT_SCHEMAS)).toEqual([route.request, route.response]);
		}
	});

	it("admits a peer's own data only, without running a getter or a proxy's traps", () => {
		const confirmed = () => ({
			role: "device",
			known: true,
			revoked: false,
			epoch: 2,
			confirmedEpoch: 2,
			capabilities: ["admin"],
			sidecarClaim: false,
			bootstrapDone: false,
		});
		expect(slack.slackConnectRouteAllows("tokens", confirmed())).toBe(true);
		let ran = 0;
		const run = (value: unknown) => () => {
			ran++;
			return value;
		};
		const getter = (value: unknown) => ({ enumerable: true, get: run(value) });
		for (const peer of [
			Object.create(confirmed()),
			Object.defineProperty(confirmed(), "revoked", getter(false)),
			Object.defineProperty(confirmed(), "role", { enumerable: false }),
			new Proxy(confirmed(), { get: run("device"), ownKeys: run(["role"]) as () => string[] }),
			{ ...confirmed(), capabilities: new Proxy(["admin"], { get: run("admin") }) },
			{ ...confirmed(), capabilities: Object.defineProperty([], "0", getter("admin")) },
			{ ...confirmed(), capabilities: Array(100).fill("admin") },
		])
			expect(slack.slackConnectRouteAllows("tokens", peer)).toBe(false);
		expect(ran).toBe(0);
	});
});

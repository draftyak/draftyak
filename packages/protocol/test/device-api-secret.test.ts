import { readFileSync } from "node:fs";
import path from "node:path";
import { type Schema, Validator } from "@cfworker/json-schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import { adminFixture, adminSubject } from "../scripts/vectors/device-api/admin.ts";
import { encoded } from "../scripts/vectors/device-api/cases.ts";
import { loosenSubject } from "../scripts/vectors/device-api/policy.ts";
import { SECRET, secretCases } from "../scripts/vectors/device-api/secret.ts";
import { SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";

type Value = Record<string, unknown>;
const route = "operation-secret";
const received = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const characters = [
	...Array(0x180).keys(),
	...[0x2024, 0x2028, 0x2029, 0x3002, 0xfeff, 0xff0f, 0xff24, 0x1f511],
].map((code) => String.fromCodePoint(code));
const validator = (schema: Parameters<typeof jsonSchemaOf>[0]): Validator =>
	new Validator(jsonSchemaOf(schema) as Schema, "2020-12", false);

describe("operation-secret", () => {
	it("takes every visible ASCII character and no other, in value, received and JSON Schema form", () => {
		const schema = validator(api.OperationSecret);
		let taken = 0;
		for (const character of characters) {
			const visible = character >= "!" && character <= "~";
			if (visible) taken++;
			for (const secret of [character, `x${character}`, `${character}x`]) {
				const label = JSON.stringify(secret);
				expect(api.checkRouteRequest(route, { secret }), label).toBe(visible);
				expect(api.checkRouteRequestBytes(route, received({ secret })), label).toBe(visible);
				expect(schema.validate({ secret }).valid, label).toBe(visible);
			}
		}
		expect(taken).toBe(94);
	});
	it("holds the longest secret under its cap and refuses a larger body before reading it", () => {
		const body = received({ secret: "\\".repeat(8192) });
		expect(body).toHaveLength(16_397);
		expect(api.checkRouteRequestBytes(route, body)).toBe(true);
		expect(api.checkRouteRequestBytes(route, received({ secret: "x".repeat(8193) }))).toBe(false);
		const escaped = Buffer.from(`{"secret":"${"\\u0078".repeat(8192)}"}`);
		expect(JSON.parse(escaped.toString())).toEqual({ secret: "x".repeat(8192) });
		expect(api.checkRouteLength(route, "request", escaped.length)).toBe(false);
		expect(api.checkRouteRequestBytes(route, escaped)).toBe(false);
	});
	it("is the only form with a place for the secret", () => {
		const file = path.resolve(
			import.meta.dirname,
			"../../../spec/schemas/device-api-v1.schema.json",
		);
		const { $defs } = JSON.parse(readFileSync(file, "utf8")) as { $defs: Record<string, Value> };
		expect(
			Object.keys($defs).filter((name) => JSON.stringify($defs[name]).includes('"secret":')),
		).toEqual(["draftyak.device-api.OperationSecret"]);

		const f = adminFixture("tool.secret-set") as Record<string, Value>;
		const review = f.review as Value;
		const challenge = f.challenge as Value;
		const statement = JSON.parse(
			Buffer.from(challenge.statement as string, "base64url").toString(),
		) as Value;
		const signed = (value: Value): Value => ({
			statement: encoded(value),
			signature: Buffer.alloc(64).toString("base64url"),
			pin: "123456",
		});
		const held = { id: SNAPSHOT_IDS.op };
		const event = {
			type: "event",
			cursor: "DYTEST-cursor",
			kind: "operations.changed",
			ids: [SNAPSHOT_IDS.op],
		};
		const accepted = { kind: "admin.v1", id: SNAPSHOT_IDS.op };
		for (const [name, check, value] of [
			[route, api.checkRouteResponse, held],
			["operation-review", api.checkRouteResponse, review],
			["challenge", api.checkRouteResponse, challenge],
			["admin", api.checkRouteRequest, signed(statement)],
			["admin", api.checkRouteResponse, accepted],
			["events", api.checkRouteResponse, event],
		] as const) {
			expect(check(name, value), name).toBe(true);
			expect(check(name, { ...value, secret: SECRET }), name).toBe(false);
		}
		const subject = { ...(review.subject as Value), secret: SECRET };
		expect(api.checkRouteResponse("operation-review", { ...review, subject })).toBe(false);
		expect(api.checkRouteRequest("admin", signed({ ...statement, secret: SECRET }))).toBe(false);
	});
	it("reads the secret once, so a later value can't replace the checked one", () => {
		let reads = 0;
		const body = {
			get secret() {
				reads++;
				return reads === 1 ? SECRET : `${SECRET}\n`;
			},
		};
		expect(api.OperationSecret.parse(body)).toEqual({ secret: SECRET });
		expect(reads).toBe(1);
	});
	it("refuses a hostile body without throwing", () => {
		const hostile = (): never => {
			throw new Error("hostile");
		};
		const throwing = { get: hostile, ownKeys: hostile, getPrototypeOf: hostile, has: hostile };
		for (const body of [
			new Proxy({ secret: SECRET }, throwing),
			new Proxy([SECRET], throwing),
			Object.defineProperty({}, "secret", { enumerable: true, get: hostile }),
			{ secret: { toString: () => SECRET } },
			{ secret: new String(SECRET) },
			{ secret: SECRET, toJSON: () => ({ secret: SECRET }) },
		])
			expect(api.checkRouteRequest(route, body)).toBe(false);
	});
	it("refuses without repeating what was typed, not even as a member's name", () => {
		const schema = validator(api.OperationSecret);
		for (const body of [
			{ secret: `${SECRET}\n` },
			{ secret: SECRET.repeat(400) },
			{ secret: [SECRET] },
			{ secret: SECRET, pin: SECRET },
			{ token: SECRET },
			{ [SECRET]: "x" },
			{ secret: SECRET, [SECRET]: "x" },
			{ secret: { [SECRET]: "x" } },
			Object.create({ [SECRET]: "x" }, { secret: { value: "x", enumerable: true } }),
			[SECRET],
			SECRET,
		]) {
			const { error } = api.OperationSecret.safeParse(body);
			expect(error).toBeDefined();
			expect(`${error}${error?.message}${JSON.stringify(error)}`).not.toContain(SECRET);
			expect(schema.validate(body).valid).toBe(false);
		}
	});
});

describe("the tool.secret-set subject", () => {
	const base = adminSubject("secret-set");
	const accepts = (endpoint: string): boolean =>
		api.AdminSecretSetSubject.safeParse({ ...base, endpoint }).success;
	it("sends a key only over https, to the owner's own machine and network too", () => {
		const schema = validator(api.AdminSecretSetSubject);
		const network = loosenSubject("email", "local-network");
		for (const address of [
			"api.example.test/v1",
			"localhost:11434/v1",
			"127.0.0.1:11434/v1",
			"10.0.0.5:8000/v1",
			"172.16.0.5:8000/v1",
			"192.168.1.20:8000/v1",
			"[::1]:11434/v1",
			"[fd7a:115c:a1e0::1]:8000/v1",
		]) {
			const plain = `http://${address}`;
			expect([accepts(plain), accepts(`https://${address}`)], address).toEqual([false, true]);
			expect(schema.validate({ ...base, endpoint: plain }).valid, address).toBe(false);
			// A provider without a key may still be reached there.
			const consent = { ...network, endpoint: plain };
			expect(api.AdminRoutingLoosenSubject.safeParse(consent).success, address).toBe(true);
		}
	});
	it("takes exactly the listed characters in an endpoint's host and path", () => {
		const listed = { host: 0, path: 0 };
		for (const character of characters) {
			const host = /^[a-z0-9.-]$/.test(character);
			const path = /^[A-Za-z0-9]$/.test(character) || "-._~!$&'()*+,;=:@/".includes(character);
			// A slash ends the host, so what follows it is read as the path.
			expect(accepts(`https://a${character}b.test/v1`), JSON.stringify(character)).toBe(
				host || character === "/",
			);
			expect(accepts(`https://api.example.test/v${character}1`), JSON.stringify(character)).toBe(
				path,
			);
			if (host) listed.host++;
			if (path) listed.path++;
		}
		expect(listed).toEqual({ host: 38, path: 80 });
	});
	it("takes exactly one spelling of an IPv6 host, and of the reserved ::/8 only ::1", () => {
		// The address with leading zeros in every group or in none, and with "::" for any run of zeros.
		const taken = (groups: readonly number[]): string[] => {
			const spellings = new Set<string>();
			for (const width of [1, 4]) {
				const text = groups.map((value) => value.toString(16).padStart(width, "0"));
				spellings.add(text.join(":"));
				for (let from = 0; from < 8; from++)
					for (let to = from + 1; groups[to - 1] === 0; to++)
						spellings.add(`${text.slice(0, from).join(":")}::${text.slice(to).join(":")}`);
			}
			return [...spellings].filter((host) => accepts(`https://[${host}]/v1`));
		};
		const loopback = [0, 0, 0, 0, 0, 0, 0, 1];
		expect(taken(loopback)).toEqual(["::1"]);
		const group = fc.oneof(fc.constant(0), fc.constant(1), fc.integer({ min: 0, max: 0xffff }));
		fc.assert(
			fc.property(fc.array(group, { minLength: 8, maxLength: 8 }), (groups) => {
				const [first = 0] = groups;
				const open = (first >= 0x100 && first < 0xff00) || groups.join() === loopback.join();
				expect(taken(groups), groups.join()).toHaveLength(open ? 1 : 0);
			}),
			{ numRuns: 1_000 },
		);
	});
	it("names an endpoint that a URL parser leaves as it is", () => {
		const endpoints = secretCases()
			.filter(({ id, valid }) => id.startsWith("secret-endpoint-") && valid)
			.map(({ value }) => (value as Value).endpoint as string)
			.filter((endpoint) => endpoint.length < 100 && !endpoint.includes("xn--"));
		const pieces =
			"a 0 0: ::0 1 v1 - . .. / // : :80 :443 :8443 @ me@ ? # %2e % \\ _ ~ ' ( ; = [ ] http:// é ａ".split(
				" ",
			);
		pieces.push(" ", "\t", "\n", "\r", "\u00ad", "\u200b", "\u3002");
		let accepted = 0;
		let refused = 0;
		fc.assert(
			fc.property(
				fc.constantFrom(...endpoints),
				fc.array(fc.tuple(fc.nat(99), fc.constantFrom(...pieces)), { maxLength: 3 }),
				(start, changes) => {
					let endpoint = start;
					for (const [at, piece] of changes)
						endpoint = endpoint.slice(0, at) + piece + endpoint.slice(at);
					if (!accepts(endpoint)) {
						refused++;
						return;
					}
					accepted++;
					const url = new URL(endpoint);
					expect(url.href).toBe(endpoint);
					expect([url.username, url.password, url.search, url.hash]).toEqual(["", "", "", ""]);
				},
			),
			{ numRuns: 5_000 },
		);
		expect(accepted).toBeGreaterThan(500);
		expect(refused).toBeGreaterThan(500);
	});
	it("is never stricter in the exported JSON Schema, which can't state every rule", () => {
		const schema = validator(api.AdminSecretSetSubject);
		const looser: string[] = [];
		for (const { id, valid, value } of secretCases().filter(
			(entry) => entry.schema === "AdminSecretSetSubject",
		)) {
			const taken = schema.validate(value).valid;
			if (valid) expect(taken, id).toBe(true);
			else if (taken) looser.push(id);
		}
		expect(looser.length).toBeGreaterThan(0);
		expect(looser.filter((id) => !/^secret-(?:endpoint|subject-name)-/.test(id))).toEqual([]);
	});
});

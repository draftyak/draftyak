import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSubject } from "../../scripts/vectors/device-api/admin.ts";
import { AdminSecretSetSubject, OperationSecret } from "../../src/device-api.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

const base = adminSubject("secret-set");
const authorities = [
	"api.example.test",
	"api.example.test:8443",
	"api.example.test:443",
	"api.example.test:80",
	"localhost:11434",
	"3090box",
	"xn--bcher-kva.example",
	"127.0.0.1:1234",
	"192.168.1.20",
	"223.255.255.255",
	"0177.0.0.1",
	"[::1]:11434",
	"[fd7a:115c:a1e0::1]",
	"[2001:2:3:4:5:6:7:8]",
	"[2001:0:3:4:5:6:7:8]",
	"[2001::3:4:5:6:7:8]",
	"[::ffff:7f00:1]",
];
// The one scheme an endpoint may have comes up more often, so that both answers are common.
const schemes = ["https://", "https://", "https://", "https://", "http://", "HTTPS://", "ws://"];
const paths = ["/", "/v1", "/v1/chat/completions", "//v1", "/v1/../v2", "/.../v1", "/v1/."];
const pieces =
	"a F 0 1 9 x 0x fe80 ff02 - _ . .. / // : :: :0 :80 :443 :65535 :65536 @ me@ ? # % %2e \\ [ ] ~ ' é ａ".split(
		" ",
	);
pieces.push("", " ", "\t", "\n", "\r", "\u0000", "\u007f", "\u00ad", "\u200b", "\u3002");

describe("cross-language operation secrets", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	const rust = (schema: string, value: unknown): Promise<unknown> =>
		checker.run("device-api", { action: "schema", schema, value });
	it("agree on endpoints with a few characters inserted, removed or replaced", {
		tags: ["requires:cargo"],
	}, async () => {
		const taken = { true: 0, false: 0 };
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...schemes),
				fc.constantFrom(...authorities),
				fc.constantFrom(...paths),
				fc.array(fc.tuple(fc.nat(60), fc.nat(2), fc.constantFrom(...pieces)), { maxLength: 3 }),
				async (scheme, authority, path, changes) => {
					let endpoint = scheme + authority + path;
					for (const [at, removed, piece] of changes)
						endpoint = endpoint.slice(0, at) + piece + endpoint.slice(at + removed);
					const value = { ...base, endpoint };
					const valid = AdminSecretSetSubject.safeParse(value).success;
					expect(await rust("AdminSecretSetSubject", value), JSON.stringify(endpoint)).toEqual({
						valid,
					});
					taken[`${valid}`]++;
				},
			),
			{ numRuns: 5_000 },
		);
		expect(taken.true).toBeGreaterThan(500);
		expect(taken.false).toBeGreaterThan(500);
	});
	it("agree on secrets of any text", { tags: ["requires:cargo"] }, async () => {
		const taken = { true: 0, false: 0 };
		const visible = fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCodePoint(code));
		await fc.assert(
			fc.asyncProperty(
				fc.array(visible, { maxLength: 60 }).map((characters) => characters.join("")),
				fc.oneof(
					fc.constantFrom("", "", " ", "\n", "\r\n", "\t", "\u0000", "\u007f", "é", "ａ", "\u2028"),
					fc.string({ unit: "grapheme", maxLength: 2 }),
				),
				fc.nat(60),
				async (text, piece, at) => {
					const value = { secret: text.slice(0, at) + piece + text.slice(at) };
					const valid = OperationSecret.safeParse(value).success;
					expect(await rust("OperationSecret", value), JSON.stringify(value)).toEqual({ valid });
					taken[`${valid}`]++;
				},
			),
			{ numRuns: 2_000 },
		);
		expect(taken.true).toBeGreaterThan(200);
		expect(taken.false).toBeGreaterThan(200);
	});
});

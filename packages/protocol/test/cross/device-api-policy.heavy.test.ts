import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminFixture, adminSubject } from "../../scripts/vectors/device-api/admin.ts";
import {
	autoDraftSubject,
	channels,
	loosenSubject,
} from "../../scripts/vectors/device-api/policy.ts";
import { checkChallenge, DEVICE_API_SCHEMAS, OperationRequest } from "../../src/device-api.ts";
import { RoutingDestination } from "../../src/entities/routing.ts";
import { jcsSha256 } from "../../src/hash.ts";
import { AI_HTTP_PROFILES } from "../../src/manifest/ai-http.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

type ObjectValue = Record<string, unknown>;
const PIN = "security.pin-change";
const LOOSEN = "policy.routing-loosen";
const AUTO_DRAFT = "policy.auto-draft-enable";
const schemaOf: Readonly<Record<string, string>> = {
	[PIN]: "AdminPinChangeSubject",
	[LOOSEN]: "AdminRoutingLoosenSubject",
	[AUTO_DRAFT]: "AdminAutoDraftEnableSubject",
};
// Mostly a value that passes, so that one wrong member often decides alone.
const mostly = (usual: fc.Arbitrary<unknown>, other: fc.Arbitrary<unknown>) =>
	fc.oneof({ weight: 14, arbitrary: usual }, { weight: 1, arbitrary: other });
const ulid = fc.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const last = Number.MAX_SAFE_INTEGER;
const version = mostly(
	fc.oneof(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: last - 2, max: last - 1 })),
	fc.oneof(
		fc.constantFrom(0, -1, last, last + 1, 2 ** 64, 1.5, "1", null, true, [1]),
		fc.double({ noNaN: true, noDefaultInfinity: true }),
	),
);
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
	"[1:2:3:4:5:6:7:8]",
	"[1::3:4:5:6:7:8]",
	"[::ffff:7f00:1]",
];
// The two schemes an endpoint may have come up more often, so that both answers are common.
const schemes = ["http://", "http://", "https://", "https://", "HTTP://", "ws://"];
const paths = ["/", "/v1", "/v1/chat/completions", "//v1", "/v1/../v2", "/.../v1", "/v1/."];
const pieces =
	"a F 0 1 9 x 0x fe80 ff02 - _ . .. / // : :: :0 :80 :443 :65535 :65536 @ me@ ? # % %2e \\ [ ] ~ ' \u00e9 \uff41".split(
		" ",
	);
pieces.push("", " ", "\t", "\n", "\r", "\u0000", "\u007f", "\u00ad", "\u200b", "\u3002");

describe("cross-language PIN and policy reviews", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	const rust = (action: string, fields: ObjectValue): Promise<unknown> =>
		checker.run("device-api", { action, ...fields });
	// Whether both languages take the subject, in its own schema and in a challenge.
	async function taken(kind: string, subject: ObjectValue): Promise<boolean> {
		const schema = schemaOf[kind] as string;
		const label = `${kind} ${JSON.stringify(subject)}`;
		const valid = DEVICE_API_SCHEMAS[schema]?.safeParse(subject).success === true;
		expect(await rust("schema", { schema, value: subject }), label).toEqual({ valid });
		const fixture = adminFixture(kind, subject);
		const context = fixture.context as { hub: string; device: string };
		expect(checkChallenge(fixture.challenge, fixture.review, fixture.request, context), label).toBe(
			valid,
		);
		expect(await rust("challenge", fixture), label).toEqual({ valid });
		expect(await rust("hash", { value: subject }), label).toEqual({ hash: jcsSha256(subject) });
		return valid;
	}
	it("agree on policy subjects of any account, destination and acknowledgement", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		const character = fc.oneof(
			fc.integer({ min: 97, max: 122 }).map((code) => String.fromCodePoint(code)),
			fc.constantFrom("\u00e9", "\u4e2d", "\u{1f600}", '"', "\\", " "),
		);
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(LOOSEN, AUTO_DRAFT),
				fc.constantFrom(...channels),
				fc.record({
					instance: mostly(
						ulid,
						fc.constantFrom("", null, "01jaz3w3b6q8m2v0g5t9k4x7rm", adminSubject("email").account),
					),
					providerName: mostly(
						fc
							.array(character, { minLength: 1, maxLength: 20 })
							.map((characters) => `a${characters.join("")}z`),
						fc.oneof(fc.string({ unit: "grapheme" }), fc.constantFrom("", " a", "a\u200b", null)),
					),
					profile: mostly(fc.constantFrom(...AI_HTTP_PROFILES), fc.constantFrom("other-v1", null)),
					endpoint: fc
						.tuple(
							fc.constantFrom("http", "https", "https"),
							fc.constantFrom(":8443", ":1", "", ":443"),
						)
						.map(([scheme, port]) => `${scheme}://api.example.test${port}/v1`),
					destination: mostly(
						fc.constantFrom(
							"local",
							"local-network",
							"cloud-no-train",
							"cloud",
							"cloud-consumer-plan",
						),
						fc.constantFrom(...RoutingDestination.options, "", null),
					),
					disclosureVersion: version,
				}),
				mostly(fc.constant("no-train"), fc.constantFrom("may-train", true, null)),
				fc.oneof(
					{ weight: 3, arbitrary: fc.constant(undefined) },
					{
						weight: 1,
						arbitrary: fc.array(fc.constantFrom("training-off", "provider-named", "cost"), {
							maxLength: 3,
						}),
					},
				),
				mostly(fc.constant({}), fc.constantFrom({ pin: "246810" }, { teamId: null }, { alias: 1 })),
				async (kind, channel, provider, training, listed, change) => {
					let subject: ObjectValue = { ...autoDraftSubject(channel), ...provider };
					if (kind === LOOSEN) {
						const plan = provider.destination === "cloud-consumer-plan";
						const { acknowledgements } = loosenSubject(
							channel,
							plan ? "cloud-consumer-plan" : "cloud-no-train",
						);
						subject = { ...subject, training, acknowledgements: listed ?? acknowledgements };
					}
					answers[`${await taken(kind, { ...subject, ...(change as ObjectValue) })}`]++;
				},
			),
			{ numRuns: 3_000 },
		);
		expect(answers.true).toBeGreaterThan(300);
		expect(answers.false).toBeGreaterThan(300);
	});
	it("agree on whose PIN changes and from which version", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		await fc.assert(
			fc.asyncProperty(
				mostly(ulid, fc.constantFrom("", null, "01jaz3w3b6q8m2v0g5t9k4x7rm")),
				version,
				mostly(fc.constant({}), fc.constantFrom({ pin: "246810" }, { scope: "backup" })),
				async (ownerUserId, pinVersion, change) => {
					const subject = { ...adminSubject("pin-change"), ownerUserId, pinVersion };
					answers[`${await taken(PIN, { ...subject, ...(change as ObjectValue) })}`]++;
				},
			),
			{ numRuns: 1_000 },
		);
		expect(answers.true).toBeGreaterThan(200);
		expect(answers.false).toBeGreaterThan(50);
	});
	it("agree on the ids and members of their requests", { tags: ["requires:cargo"] }, async () => {
		const answers = { true: 0, false: 0 };
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(PIN, LOOSEN, AUTO_DRAFT),
				fc.array(ulid, { maxLength: 3 }),
				fc.constantFrom("as they are", "as they are", "twice", "lower case"),
				mostly(fc.constant({}), fc.constantFrom({ pin: "246810" }, { training: "no-train" })),
				async (kind, some, form, change) => {
					const ids =
						form === "twice"
							? [...some, ...some]
							: form === "lower case"
								? some.map((id) => id.toLowerCase())
								: some;
					const value = { kind, ids, ...(change as ObjectValue) };
					const valid = OperationRequest.safeParse(value).success;
					expect(
						await rust("schema", { schema: "OperationRequest", value }),
						JSON.stringify(value),
					).toEqual({ valid });
					answers[`${valid}`]++;
				},
			),
			{ numRuns: 1_000 },
		);
		expect(answers.true).toBeGreaterThan(100);
		expect(answers.false).toBeGreaterThan(100);
	});
	it("agree on endpoints with a few characters inserted, removed or replaced", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		const base = loosenSubject("email", "local-network");
		const schema = schemaOf[LOOSEN] as string;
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
					const valid = DEVICE_API_SCHEMAS[schema]?.safeParse(value).success === true;
					expect(await rust("schema", { schema, value }), JSON.stringify(endpoint)).toEqual({
						valid,
					});
					answers[`${valid}`]++;
				},
			),
			{ numRuns: 5_000 },
		);
		expect(answers.true).toBeGreaterThan(500);
		expect(answers.false).toBeGreaterThan(500);
	});
});

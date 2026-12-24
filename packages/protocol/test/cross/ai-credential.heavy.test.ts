import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminFixture } from "../../scripts/vectors/device-api/admin.ts";
import { aiSubject } from "../../scripts/vectors/device-api/ai-credential.ts";
import { encoded } from "../../scripts/vectors/device-api/cases.ts";
import { checkChallenge } from "../../src/device-api.ts";
import { jcsSha256 } from "../../src/hash.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

type ObjectValue = Record<string, unknown>;
const member = (value: ObjectValue, key: string): ObjectValue => value[key] as ObjectValue;

describe("cross-language ai credential reviews and challenges", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	it("agree on random ai credential subjects, their hashes and a changed hub", {
		tags: ["requires:cargo"],
	}, async () => {
		const name = fc
			.array(
				fc.oneof(
					fc.integer({ min: 97, max: 122 }).map((code) => String.fromCodePoint(code)),
					fc.constantFrom("é", "中", "😀", '"', "\\"),
				),
				{ minLength: 1, maxLength: 48 },
			)
			.map((characters) => characters.join(""));
		let compared = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom("connect", "disconnect"),
				fc.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
				name,
				fc.constantFrom("hub", "transfer"),
				fc.boolean(),
				fc.constantFrom(null, "owner@example.test", "zoë@example.test", "a.b+c@mail.example.test"),
				fc.integer({ min: 0, max: 1_000_000 }),
				async (operation, instance, label, flow, enablePlan, account, epoch) => {
					const connect = operation === "connect";
					const subject: ObjectValue = connect
						? { ...aiSubject("ai-connect"), instance, name: label, flow, enablePlan, account }
						: { ...aiSubject("ai-disconnect"), instance, name: label, account };
					const fixture = adminFixture(`ai.credential-${operation}`, subject);
					const review = member(fixture, "review"),
						challenge = member(fixture, "challenge");
					const statement = JSON.parse(
						Buffer.from(challenge.statement as string, "base64url").toString("utf8"),
					) as ObjectValue;
					statement.epoch = epoch;
					challenge.statement = encoded(statement);
					const context = fixture.context as { hub: string; device: string };
					expect(checkChallenge(challenge, review, fixture.request, context)).toBe(true);
					expect(await checker.run("device-api", { action: "challenge", ...fixture })).toEqual({
						valid: true,
					});
					const schema = connect ? "AdminAiConnectSubject" : "AdminAiDisconnectSubject";
					expect(
						await checker.run("device-api", { action: "schema", schema, value: subject }),
					).toEqual({ valid: true });
					for (const value of [review, challenge])
						expect(await checker.run("device-api", { action: "hash", value })).toEqual({
							hash: jcsSha256(value),
						});
					const refused = structuredClone(fixture);
					member(refused, "context").hub = "f".repeat(64);
					expect(
						checkChallenge(
							refused.challenge,
							refused.review,
							refused.request,
							refused.context as { hub: string; device: string },
						),
					).toBe(false);
					expect(await checker.run("device-api", { action: "challenge", ...refused })).toEqual({
						valid: false,
					});
					compared++;
				},
			),
			{ numRuns: 200 },
		);
		expect(compared).toBe(200);
	});
});

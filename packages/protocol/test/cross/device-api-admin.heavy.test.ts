import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	adminFixture,
	adminSubject,
	capabilityOrder,
	reviewKinds,
	subjectFor,
} from "../../scripts/vectors/device-api/admin.ts";
import { encoded } from "../../scripts/vectors/device-api/cases.ts";
import { AdminDataExportSubject, checkChallenge, OperationRequest } from "../../src/device-api.ts";
import { jcsSha256 } from "../../src/hash.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

type ObjectValue = Record<string, unknown>;
const member = (value: ObjectValue, key: string): ObjectValue => value[key] as ObjectValue;
const masks = (mask: number): string[] => capabilityOrder.filter((_, bit) => mask & (1 << bit));
// Every widening a device-capabilities subject may record, transcribed as bit masks.
const widenings: [string[], string[]][] = [];
for (let current = 1; current < 32; current++)
	for (let next = 1; next < 32; next++) {
		const added = next & ~current;
		if ((next & current) !== current || added === 0 || added & 8) continue;
		if (added & 16 && !(current & 8)) continue;
		widenings.push([masks(current), masks(next)]);
	}

describe("cross-language admin reviews and challenges", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	it("agree on random admin records, their hashes and a changed hub", {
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
				fc.constantFrom(...reviewKinds),
				fc.constantFrom("email", "chat"),
				fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,31}$/),
				fc.constantFrom("owner@example.test", "zoë@example.test", "a.b+c@mail.example.test"),
				fc.constantFrom("T0123ABCD", "E0123", null),
				name,
				fc.uint8Array({ minLength: 32, maxLength: 32 }),
				fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
				fc.constantFrom(...widenings),
				fc.integer({ min: 0, max: 1_000_000 }),
				async (kind, channel, alias, address, teamId, label, pin, time, sets, epoch) => {
					const plugin =
						kind === "plugin.install" || kind === "plugin.upgrade"
							? adminSubject(kind === "plugin.install" ? "plugin-install" : "plugin-upgrade")
							: null;
					const subject: ObjectValue =
						plugin !== null
							? {
									...plugin,
									epoch,
									to: {
										...(plugin.to as ObjectValue),
										surfaceDigest: Buffer.from(pin).toString("hex"),
									},
								}
							: kind === "account.connect"
								? channel === "email"
									? { ...adminSubject("connect-email"), alias, address }
									: { ...adminSubject("connect-chat"), alias, teamId }
								: kind.startsWith("account.")
									? channel === "email"
										? { ...adminSubject("email"), alias, address, createdAt: time }
										: { ...adminSubject("chat"), alias, teamId, createdAt: time }
									: kind === "tool.secret-set"
										? {
												...adminSubject("secret-set"),
												providerName: label,
												configurationRevision: epoch + 1,
											}
										: kind === "security.device-capabilities"
											? {
													...adminSubject("device"),
													name: label,
													transportSpkiSha256: Buffer.from(pin).toString("hex"),
													pairedAt: time,
													current: sets[0],
													capabilities: sets[1],
												}
											: kind === "data.export"
												? {
														...adminSubject(channel === "email" ? "export" : "export-chat"),
														alias,
														...(channel === "email" ? { address } : { teamId }),
														recipient: `age1${Buffer.from(pin).toString("hex").replace(/[1b]/g, "q").slice(0, 58)}`,
													}
												: kind === "security.key-rotate"
													? {
															...adminSubject("key-rotate"),
															newHub: Buffer.from(pin).toString("hex"),
															epoch,
															devices: epoch + 1,
														}
													: adminSubject(subjectFor(kind));
					const fixture = adminFixture(kind, subject);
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
		expect(widenings).toHaveLength(96);
	});
	it("agree on random addresses to bind and to advertise", {
		tags: ["requires:cargo"],
	}, async () => {
		const host = fc.oneof(
			fc.ipV4(),
			fc.ipV4Extended(),
			fc.ipV6().map((text) => `[${text}]`),
			fc
				.array(fc.oneof(fc.constant(0), fc.nat(0xffff)), { minLength: 8, maxLength: 8 })
				.map((groups) => groups.map((group) => group.toString(16)).join(":"))
				.map((text) => new URL(`ws://[${text}]`).hostname),
			fc
				.array(fc.constantFrom("0", "1", "fd00", "ff02", "ffff", "2001", ""), { maxLength: 9 })
				.map((groups) => `[${groups.join(":")}]`),
			fc.domain(),
			fc.string({ unit: fc.constantFrom(..."0123456789abcdefx.-"), maxLength: 12 }),
		);
		const port = fc.oneof(
			{ weight: 4, arbitrary: fc.integer({ min: 1, max: 65_535 }).map(String) },
			{ weight: 1, arbitrary: fc.constantFrom("", "0", "01", "+1", " 1", "65536") },
		);
		const taken = { address: 0, addresses: 0 };
		await fc.assert(
			fc.asyncProperty(host, port, async (name, number) => {
				const address = `${name}:${number}`;
				for (const [member, value] of [
					["address", { kind: "access.bind-address-add", ids: [], address }],
					["addresses", { kind: "access.advertised-addresses-set", ids: [], addresses: [address] }],
				] as const) {
					const valid = OperationRequest.safeParse(value).success;
					const request = { action: "schema", schema: "OperationRequest", value };
					expect(await checker.run("device-api", request), address).toEqual({ valid });
					if (valid) taken[member]++;
				}
			}),
			{ numRuns: 2000 },
		);
		expect(taken.address).toBeGreaterThan(150);
		expect(taken.addresses).toBeGreaterThan(400);
	});
	it("agree on random keys to export to, in the request and in the record", {
		tags: ["requires:cargo"],
	}, async () => {
		const letters = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
		const key = fc
			.string({ unit: fc.constantFrom(...letters), minLength: 58, maxLength: 58 })
			.map((data) => `age1${data}`);
		const recipient = fc.oneof(
			key,
			fc
				.tuple(key, fc.nat(61), fc.constantFrom("", "qq", ..."age1bioQ \n\u0131"))
				.map(([text, at, other]) => text.slice(0, at) + other + text.slice(at + 1)),
			fc.string({ unit: fc.constantFrom(...letters, ..."1bioAGE-"), maxLength: 70 }),
		);
		const seen = { taken: 0, refused: 0 };
		await fc.assert(
			fc.asyncProperty(recipient, fc.boolean(), async (text, chat) => {
				const subject = adminSubject(chat ? "export-chat" : "export");
				const request = { kind: "data.export", ids: [subject.account], recipient: text };
				const record = { ...subject, recipient: text };
				const valid = OperationRequest.safeParse(request).success;
				expect(AdminDataExportSubject.safeParse(record).success, text).toBe(valid);
				for (const [schema, value] of [
					["OperationRequest", request],
					["AdminDataExportSubject", record],
				] as const)
					expect(
						await checker.run("device-api", { action: "schema", schema, value }),
						text,
					).toEqual({ valid });
				seen[valid ? "taken" : "refused"]++;
			}),
			{ numRuns: 1000 },
		);
		expect(seen.taken).toBeGreaterThan(200);
		expect(seen.refused).toBeGreaterThan(200);
	});
});

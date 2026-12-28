import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FLOW_ID, type RelayCase } from "../../scripts/vectors/oauth-relay.ts";
import { canonicalize } from "../../src/jcs.ts";
import {
	checkSlackConnectRequest,
	parseSlackConnectRequestBytes,
} from "../../src/slack-connect.ts";
import { hex, vectorFiles } from "../vectors.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

const files = vectorFiles<{ routes?: unknown; cases: RelayCase[] }>("slack-connect");
const token = (prefix: string): fc.Arbitrary<string> =>
	fc
		.tuple(
			fc.constantFrom(prefix, prefix, prefix, prefix, prefix, "xoxp-", "xapp-", "xoxb-", ""),
			fc.oneof(
				fc.string({ unit: "binary-ascii", minLength: 1, maxLength: 3 }),
				fc.integer({ min: 1022, max: 1026 }).map((length) => "x".repeat(length)),
				fc.constant('DYTEST-"\\token"'),
				fc.string({ maxLength: 2 }),
			),
		)
		.map((parts) => parts.join(""));

describe("cross-language Slack connect", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	const run = (fields: Readonly<Record<string, unknown>>) => checker.run("slack-connect", fields);

	it("matches the route table and every shared vector", { tags: ["requires:cargo"] }, async () => {
		const [, routes] = files.find(([name]) => name === "routes.json") ?? [];
		expect(await run({ action: "catalogue" })).toEqual({ routes: routes?.routes });
		let compared = 0;
		for (const [, file] of files)
			for (const { padToBytes, ...fields } of file.cases) {
				const request: Record<string, unknown> = { ...fields };
				if (typeof padToBytes === "number") {
					const json = Buffer.from(JSON.stringify(fields.value));
					request.receivedHex = hex(
						Buffer.concat([json, Buffer.alloc(padToBytes - json.length, 0x20)]),
					);
				}
				expect(await run(request), fields.id).toEqual({ valid: fields.valid });
				compared++;
			}
		expect(compared).toBeGreaterThan(150);
	});

	it("accepts the bodies Rust writes, and Rust refuses what TS refuses", {
		tags: ["requires:cargo"],
	}, async () => {
		const requests = fc.record({
			flowId: fc.oneof(
				{ arbitrary: fc.constant(FLOW_ID), weight: 9 },
				fc.string({ maxLength: 26 }),
			),
			userToken: token("xoxp-"),
			appToken: token("xapp-"),
		});
		const taken = { true: 0, false: 0 };
		await fc.assert(
			fc.asyncProperty(requests, async (value) => {
				const answer = await run({ action: "build", ...value });
				const valid = checkSlackConnectRequest("tokens", value);
				taken[`${valid}`]++;
				if (!valid) {
					expect(answer).toEqual({ refused: true });
					return;
				}
				const bytes = Buffer.from(answer.hex as string, "hex");
				expect(bytes.toString()).toBe(canonicalize(value));
				expect(parseSlackConnectRequestBytes("tokens", bytes)).toEqual(value);
			}),
			{ numRuns: 2000 },
		);
		expect(taken.true).toBeGreaterThan(200);
		expect(taken.false).toBeGreaterThan(200);
	});
});

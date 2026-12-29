import { describe, expect, it } from "vitest";
import type { RelayCase } from "../scripts/vectors/oauth-relay.ts";
import * as slack from "../src/slack-connect.ts";
import { vectorFiles } from "./vectors.ts";

interface SlackFile {
	readonly format: string;
	readonly routes?: unknown;
	readonly cases: readonly RelayCase[];
}
const files = vectorFiles<SlackFile>("slack-connect");
const cases = files.flatMap(([, file]) => file.cases);
const byValue = {
	request: slack.checkSlackConnectRequest,
	response: slack.checkSlackConnectResponse,
};
const byBytes = {
	request: slack.checkSlackConnectRequestBytes,
	response: slack.checkSlackConnectResponseBytes,
};

function evaluate(vector: RelayCase): boolean {
	const route = vector.route as string;
	switch (vector.action) {
		case "access":
			return slack.slackConnectRouteAllows(route, vector.peer);
		case "cap":
			return slack.checkSlackConnectLength(
				route,
				vector.direction as "request" | "response",
				vector.length as number,
			);
		case "request":
		case "response": {
			if (typeof vector.receivedHex === "string")
				return byBytes[vector.action](route, Buffer.from(vector.receivedHex, "hex"));
			const json = Buffer.from(JSON.stringify(vector.value));
			if (typeof vector.padToBytes === "number") {
				if (vector.padToBytes < json.length)
					throw new Error(`${vector.id}: padding would truncate`);
				const spaces = Buffer.alloc(vector.padToBytes - json.length, 0x20);
				return byBytes[vector.action](route, Buffer.concat([json, spaces]));
			}
			// The same value as compact received JSON gets the same answer.
			const valid = byValue[vector.action](route, vector.value);
			expect(byBytes[vector.action](route, json), `${vector.id} as received JSON`).toBe(valid);
			return valid;
		}
		default:
			throw new Error(`unhandled Slack connect action ${vector.action}`);
	}
}

describe("shared Slack connect vectors", () => {
	it("hold the route catalogue and both case files", () => {
		expect(files.map(([name]) => name)).toEqual(["cases.json", "routes.json"]);
		for (const [, file] of files) expect(file.format).toBe("draftyak.vectors.slack-connect.v1");
		const [, routes] = files.find(([name]) => name === "routes.json") ?? [];
		expect(slack.SLACK_CONNECT_ROUTES).toEqual(routes?.routes);
		expect(slack.SLACK_CONNECT_ROUTES.map((route) => route.id)).toEqual(["tokens"]);
		expect(new Set(cases.map((vector) => vector.id)).size).toBe(cases.length);
	});

	it("show no step of the Gmail connection", () => {
		expect(JSON.stringify(files)).not.toMatch(/gmail|google/i);
	});

	it("hold only made-up tokens, which no digit follows as in a real one", () => {
		let tokens = 0;
		for (const vector of cases) {
			const received = typeof vector.receivedHex === "string" ? vector.receivedHex : "";
			const text = `${JSON.stringify(vector.value)}${Buffer.from(received, "hex")}`;
			for (const [, next] of text.matchAll(/(?:xox[a-z]|xapp)-(.?)/g)) {
				tokens++;
				expect(next, vector.id).not.toMatch(/[0-9]/);
			}
		}
		expect(tokens).toBeGreaterThan(200);
	});

	for (const vector of cases) it(vector.id, () => expect(evaluate(vector)).toBe(vector.valid));
});

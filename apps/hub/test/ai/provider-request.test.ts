import { expect, it } from "vitest";
import { draftCandidate, metadataCandidate } from "../../src/ai/provider-request.ts";

const ENDPOINT = "https://provider.example.invalid/v1/drafts";
const headers = [["accept", "text/event-stream"]] as const;
const asked = { method: "POST", url: ENDPOINT, headers, body: { base64: "e30" }, stream: true };
/** What a plugin may ask the hub for elsewhere, but not for a draft, a test or a model list. */
const EXTRAS = [
	{ saveAs: "blob" },
	{ sendTicket: "DYTEST" },
	{ lookupPermit: "A".repeat(43) },
	{ redirect: "follow" },
];

it("takes one streamed POST to the instance's own address for a draft", () => {
	expect(draftCandidate(asked, ENDPOINT)).toEqual({
		method: "POST",
		url: ENDPOINT,
		headers,
		body: Buffer.from("{}"),
	});
	for (const other of [
		{ method: "PUT" },
		{ url: `${ENDPOINT}?more=1` },
		{ url: "https://other.example.invalid/v1/drafts" },
		{ stream: false },
		{ stream: undefined },
		{ body: undefined },
		{ body: { ref: "01J00000000000000000000000" } },
		...EXTRAS,
	])
		expect(() => draftCandidate({ ...asked, ...other }, ENDPOINT)).toThrow();
});

it("takes a GET without a body for a test and a model list", () => {
	const row = { method: "GET", url: "https://provider.example.invalid/v1/models", headers };
	expect(metadataCandidate(row)).toEqual(row);
	for (const other of [{ method: "HEAD" }, { method: "POST" }, { body: { base64: "" } }, ...EXTRAS])
		expect(() => metadataCandidate({ ...row, ...other })).toThrow();
});

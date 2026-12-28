import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { linkAddresses } from "../scripts/vectors/device-api/messages.ts";
import { SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { CONFIRMATION_PRESETS } from "../src/entities/device.ts";
import { changedLinkAddress } from "./changed-link-address.ts";

const messageId = "01JAZ3W3B6Q8M2V0G5T9K4X7RS";
const received = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const throwing = new Proxy(
	{},
	{
		get: () => {
			throw new Error("read");
		},
	},
);
const peer = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 1,
	confirmedEpoch: 1,
	capabilities: ["read"],
	sidecarClaim: false,
	bootstrapDone: true,
};

describe("the address of a link over the device API", () => {
	const route = "message-link";
	const request = { messageId, link: 3 };
	const answer = { ...request, address: "https://news.example.test/a?b=c" };
	const takes = (address: string): boolean =>
		api.checkRouteResponseBytes(route, received({ ...request, address }));
	it("comes in the one form that the URL standard gives it", () => {
		for (const [label, address] of Object.entries(linkAddresses)) {
			expect(new URL(address).href, label).toBe(address);
			expect(takes(address), label).toBe(true);
		}
		for (const written of [
			"HTTPS://News.Example.test",
			"https://news.example.test:443/",
			"https://news.example.test/a/../b",
			"https:\\\\news.example.test\\b",
			"http://192.0.2.10:80",
			"http://3221225994/",
			"http://0300.0.2.10./",
			"http://192.0.0x20a/",
			"https://[2001:DB8:0::10]/",
		]) {
			const { href } = new URL(written);
			expect(href, written).not.toBe(written);
			expect(takes(href), written).toBe(true);
		}
	});
	it("leads a browser to the host and port that a person reads in it", () => {
		let accepted = 0;
		fc.assert(
			fc.property(changedLinkAddress, (address) => {
				if (!takes(address)) return;
				accepted++;
				// A browser refuses some names, such as one with broken Punycode.
				if (!URL.canParse(address)) return;
				const { origin, username, password } = new URL(address);
				expect(address.startsWith(`${origin}/`), address).toBe(true);
				expect(username + password, address).toBe("");
			}),
			{ numRuns: 5_000 },
		);
		expect(accepted).toBeGreaterThan(1_000);
	});
	it("leads to a web page and names nobody", () => {
		for (const address of [
			"javascript:alert(1)//",
			"file:///C:/DYTEST",
			"ms-settings:",
			"data:text/html,DYTEST",
			"https://bank.example.test@other.example.test/",
			"https://owner:DYTEST@news.example.test/",
		])
			expect(takes(address), address).toBe(false);
	});
	it("holds no sign that could end an argument or read as another address", () => {
		for (const sign of ['"', "<", ">", "\\", "^", "\u0060", "{", "|", "}", " ", "\u0000", "\u00e9"])
			for (const address of [
				`https://news.example.test/${sign}`,
				`https://news.example.test/?${sign}`,
				`https://news.example.test/#${sign}`,
				`https://news.example.test${sign}/`,
			])
				expect(takes(address), JSON.stringify(address)).toBe(false);
	});
	it("fits into the answer at its longest", () => {
		const start = "https://news.example.test/";
		const longest = start.padEnd(api.LINK_ADDRESS_MAX, "a");
		expect(takes(longest)).toBe(true);
		expect(takes(`${longest}a`)).toBe(false);
	});
	it("is believed only for the asked message and link", () => {
		for (const [changedAnswer, changedRequest, valid] of [
			[{}, {}, true],
			[{ link: api.MESSAGE_LINKS_MAX }, { link: api.MESSAGE_LINKS_MAX }, true],
			[{ link: api.MESSAGE_LINKS_MAX + 1 }, { link: api.MESSAGE_LINKS_MAX + 1 }, false],
			[{ link: 4 }, {}, false],
			[{}, { link: 4 }, false],
			[{ messageId: SNAPSHOT_IDS.login }, {}, false],
			[{}, { messageId: SNAPSHOT_IDS.login }, false],
			[{ host: "news.example.test" }, {}, false],
			[{}, { host: "news.example.test" }, false],
		] as const) {
			const found = { ...answer, ...changedAnswer },
				asked = { ...request, ...changedRequest };
			expect(api.checkMessageLink(found, asked), JSON.stringify([found, asked])).toBe(valid);
		}
		expect(api.checkMessageLink(throwing, request)).toBe(false);
		expect(api.checkMessageLink(answer, throwing)).toBe(false);
	});
	it("is for every confirmed device that may read, and for no other", () => {
		for (const [preset, capabilities] of Object.entries(CONFIRMATION_PRESETS))
			expect(api.routeAllows(route, { ...peer, capabilities }), preset).toBe(true);
		for (const changed of [
			{ capabilities: ["draft", "organize", "approve", "admin"] },
			{ confirmedEpoch: null },
			{ confirmedEpoch: 0 },
			{ revoked: true },
			{ role: "host:sms" },
		])
			expect(api.routeAllows(route, { ...peer, ...changed }), JSON.stringify(changed)).toBe(false);
	});
});

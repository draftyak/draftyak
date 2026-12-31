import { createHash, randomBytes } from "node:crypto";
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
			"https://news.example.test/a/%2E%2e/b",
			"https://news.example.test/a/.",
			"https://news.example.test/?q='x'",
			"https:\\\\news.example.test\\b",
			"http://192.0.2.10:80",
			"http://3221225994/",
			"http://0300.0.2.10./",
			"http://192.0.0x20a/",
			"https://[2001:DB8:0::10]/",
		]) {
			const { href } = new URL(written);
			expect(href, written).not.toBe(written);
			expect(takes(written), written).toBe(false);
			expect(takes(href), written).toBe(true);
		}
	});
	it("leads a browser to exactly the page that a person reads in it", () => {
		let accepted = 0;
		fc.assert(
			fc.property(changedLinkAddress, (address) => {
				if (!takes(address)) return;
				accepted++;
				// A browser refuses some names, such as one with broken Punycode.
				if (!URL.canParse(address)) return;
				const { href, username, password } = new URL(address);
				expect(href).toBe(address);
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

describe("an attachment over the device API", () => {
	const route = "attachment-part";
	const PART = api.ATTACHMENT_PART_BYTES;
	const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
	const partAt = (bytes: Buffer, offset: number): api.AttachmentPart => ({
		messageId,
		sha256: hash(bytes),
		offset,
		data: bytes.subarray(offset, offset + PART).toString("base64url"),
	});
	it("is rebuilt at any size from the parts asked for, in any order and more than once", () => {
		for (const size of [0, 1, PART - 1, PART, PART + 1, 2 * PART + 77]) {
			const bytes = randomBytes(size),
				listed = { size, sha256: hash(bytes) },
				saved = Buffer.alloc(size),
				offsets = [0];
			for (let offset = PART; offset < size; offset += PART) offsets.push(offset);
			for (const offset of [...offsets.toReversed(), 0]) {
				const request = { messageId, sha256: listed.sha256, offset };
				expect(api.checkRouteRequestBytes(route, received(request))).toBe(true);
				const answer = received(partAt(bytes, offset));
				expect(api.checkRouteResponseBytes(route, answer)).toBe(true);
				const part = JSON.parse(answer.toString("utf8")) as api.AttachmentPart;
				expect(api.checkAttachmentPart(part, request, listed.size)).toBe(true);
				Buffer.from(part.data, "base64url").copy(saved, offset);
			}
			expect(hash(saved)).toBe(listed.sha256);
			const end = { messageId, sha256: listed.sha256, offset: Math.ceil(size / PART) * PART };
			if (size > 0)
				expect(api.checkAttachmentPart({ ...end, data: "" }, end, listed.size)).toBe(false);
		}
	});
	it("is refused when a part is cut short, too long, moved or from elsewhere", () => {
		const bytes = randomBytes(2 * PART),
			part = partAt(bytes, PART),
			{ data: _, ...request } = part;
		expect(api.checkAttachmentPart(part, request, bytes.byteLength)).toBe(true);
		for (const wrong of [
			{ ...part, data: bytes.subarray(PART, 2 * PART - 1).toString("base64url") },
			{ ...part, data: "" },
			partAt(bytes, 0),
			{ ...part, messageId: SNAPSHOT_IDS.login },
			{ ...part, sha256: "b".repeat(64) },
			{ ...part, filename: "DYTEST.pdf" },
		])
			expect(api.checkAttachmentPart(wrong, request, bytes.byteLength)).toBe(false);
		for (const size of [2 * PART - 1, 2 * PART + 1, PART, 0, -1, 0.5, Number.NaN])
			expect(api.checkAttachmentPart(part, request, size), `${size}`).toBe(size === 2 * PART + 1);
		expect(api.checkAttachmentPart(throwing, request, bytes.byteLength)).toBe(false);
		expect(api.checkAttachmentPart(part, throwing, bytes.byteLength)).toBe(false);
	});
	it("ends where the largest message ends", () => {
		const last = api.ATTACHMENT_MAX_BYTES - PART;
		const request = { messageId, sha256: "a".repeat(64), offset: last };
		const part = { ...request, data: Buffer.alloc(PART).toString("base64url") };
		expect(api.checkAttachmentPart(part, request, api.ATTACHMENT_MAX_BYTES)).toBe(true);
		expect(api.checkAttachmentPart(part, request, api.ATTACHMENT_MAX_BYTES + 1)).toBe(false);
		expect(api.checkRouteRequest(route, { ...request, offset: last + PART })).toBe(false);
		expect(received(part).byteLength).toBeLessThan(1_048_576);
	});
	it("is for every confirmed device that may read, and for no other", () => {
		for (const [preset, capabilities] of Object.entries(CONFIRMATION_PRESETS))
			expect(api.routeAllows(route, { ...peer, capabilities }), preset).toBe(true);
		for (const changed of [
			{ capabilities: ["draft", "organize", "approve", "admin"] },
			{ confirmedEpoch: null },
			{ revoked: true },
		])
			expect(api.routeAllows(route, { ...peer, ...changed }), JSON.stringify(changed)).toBe(false);
	});
});

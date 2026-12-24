import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { zeroPatterns } from "../scripts/vectors/device-api/addresses.ts";
import { adminFixture, adminSubject } from "../scripts/vectors/device-api/admin.ts";
import { SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { PairingPayload } from "../src/pairing.ts";

type Value = Record<string, unknown>;
const bind = { kind: "access.bind-address-add", ids: [] };
const advertise = { kind: "access.advertised-addresses-set", ids: [] };
const asks = (value: unknown): boolean => api.OperationRequest.safeParse(value).success;
const binds = (address: unknown): boolean => asks({ ...bind, address });
const advertises = (...addresses: unknown[]): boolean => asks({ ...advertise, addresses });

// Every way to write eight groups: in full, padded, in upper case, and with "::" for each run.
function spellings(groups: readonly string[]): string[] {
	const texts = [groups.join(":"), groups.map((group) => group.padStart(4, "0")).join(":")];
	for (let from = 0; from < 8; from++)
		for (let to = from + 1; to <= 8 && groups[to - 1] === "0"; to++)
			texts.push(`${groups.slice(0, from).join(":")}::${groups.slice(to).join(":")}`);
	return [...new Set([...texts, ...texts.map((text) => text.toUpperCase())])];
}
const groupsOf = (address: string): string[] => {
	const [before = "", after] = address.slice(1, address.lastIndexOf("]")).split("::");
	const parts = (text: string): string[] => (text === "" ? [] : text.split(":"));
	if (after === undefined) return parts(before);
	const zeros = 8 - parts(before).length - parts(after).length;
	return [...parts(before), ...Array.from({ length: zeros }, () => "0"), ...parts(after)];
};

describe("the address of an access request", () => {
	it("has exactly one spelling for every pattern of zero groups", () => {
		const patterns = zeroPatterns();
		expect(patterns).toHaveLength(128);
		for (const address of patterns) {
			const taken = spellings(groupsOf(address)).filter((text) => binds(`[${text}]:8443`));
			expect(taken.map((text) => `[${text}]:8443`)).toEqual([address]);
		}
	});
	it("is never every interface, nor an IPv4 address written as IPv6", () => {
		const hosts = ["0.0.0.0", "0", "0x0", "localhost.", "*", "[::0.0.0.0]", "[::ffff:0.0.0.0]"];
		for (const high of [
			["0", "0", "0", "0", "0", "0"],
			["0", "0", "0", "0", "0", "ffff"],
			["0", "0", "0", "0", "ffff", "0"],
			["64", "ff9b", "0", "0", "0", "0"],
		])
			for (const low of [
				["0", "0"],
				["c0a8", "114"],
				["7f00", "1"],
				["0", "2"],
			])
				hosts.push(...spellings([...high, ...low]).map((text) => `[${text}]`));
		expect(hosts.length).toBeGreaterThan(200);
		for (const host of hosts) {
			expect(binds(`${host}:8443`), host).toBe(false);
			expect(advertises(`${host}:8443`), host).toBe(false);
		}
		expect(binds("[::1]:8443") && advertises("[::1]:8443")).toBe(true);
	});
	it("is what a URL parser and a pairing code read from it, whatever the text", () => {
		let taken = 0;
		const text = fc.oneof(
			fc.string(),
			fc.string({ unit: fc.constantFrom(..."0123456789abcdefx.:[]-%") }),
			fc
				.array(fc.constantFrom("0", "1", "fd00", "ff02", "ffff", "2001", ""), { maxLength: 9 })
				.map((groups) => `[${groups.join(":")}]:8443`),
		);
		fc.assert(
			fc.property(text, (address) => {
				const accepted = advertises(address);
				expect(!binds(address) || accepted).toBe(true);
				if (!accepted) return;
				taken++;
				expect(new URL(`ws://${address}/`).host).toBe(address.replace(/:80$/, ""));
				expect(PairingPayload.shape.addr.safeParse([address]).success).toBe(true);
			}),
			{ numRuns: 5000 },
		);
		expect(taken).toBeGreaterThan(20);
	});
	it("is a name, or has a port below 1024, only in the advertised setting", () => {
		for (const address of [
			"hub.home.arpa:8443",
			"hub:8443",
			"1.example:8443",
			"192.168.1.20:443",
			"192.168.1.20:1023",
			"[fd7a:115c:a1e0::1]:1",
		]) {
			expect(advertises(address), address).toBe(true);
			expect(binds(address), address).toBe(false);
		}
		expect(binds("192.168.1.20:1024") && binds("[fd7a:115c:a1e0::1]:65535")).toBe(true);
	});
});

describe("access reviews", () => {
	it("show the asked value beside the hub's own record", () => {
		for (const [request, name, member] of [
			[bind, "bind-address", "address"],
			[advertise, "advertised-addresses", "addresses"],
		] as const) {
			const subject = adminSubject(name);
			const value = { ...request, [member]: subject[member] };
			expect(api.OperationRequest.parse(value)).toEqual(value);
			const { review } = adminFixture(request.kind, subject) as { review: Value };
			expect(api.OperationReview.parse(review).subject).toEqual(subject);
			for (const change of [
				{ current: subject.current },
				{ [member]: undefined },
				{ ids: [SNAPSHOT_IDS.account] },
			])
				expect(asks({ ...value, ...change }), `${name} ${JSON.stringify(change)}`).toBe(false);
		}
	});
	it("hold only a change: a new address, or another list or order", () => {
		const [a, b] = ["10.0.0.1:8443", "10.0.0.2:8443"];
		const adds = (current: string[], address: string): boolean =>
			api.AdminBindAddressSubject.safeParse({ current, address }).success;
		const sets = (current: string[], addresses: string[]): boolean =>
			api.AdminAdvertisedAddressesSubject.safeParse({ current, addresses }).success;
		expect(adds([], a) && adds([b], a)).toBe(true);
		expect(adds([a], a) || adds([b, b], a)).toBe(false);
		expect(sets([], [a]) && sets([a], []) && sets([a, b], [b, a]) && sets([a], [a, b])).toBe(true);
		expect(sets([], []) || sets([a, b], [a, b]) || sets([a], [b, b])).toBe(false);
	});
	it("take at most eight addresses, the new one included", () => {
		const hosts = Array.from({ length: 9 }, (_, index) => `10.0.0.${index + 1}:8443`);
		for (let count = 0; count <= 9; count++) {
			const list = hosts.slice(0, count);
			expect(advertises(...list), `${count}`).toBe(count <= 8);
			const subject = { current: list, address: "[::1]:8443" };
			expect(api.AdminBindAddressSubject.safeParse(subject).success, `${count}`).toBe(count < 8);
		}
	});
});

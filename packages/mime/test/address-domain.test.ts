import { EmailAddress } from "@draftyak/protocol/entities/common";
import { describe, expect, it } from "vitest";
import { canonicalAddress, normalizeAddresses } from "../src/index.ts";

describe("shared normalized address contract", () => {
	it.each(["0x7f.1", "127.1", "0127.0.0.1", "2130706433", "127.0.0.1", "localhost"])(
		"refuses numeric and single-label domains: %s",
		(domain) => {
			expect(() => canonicalAddress(`Owner@${domain}`)).toThrowError(
				expect.objectContaining({ code: "BAD_ADDRESS" }),
			);
			expect(() => normalizeAddresses([`Owner@${domain}`])).toThrowError(
				expect.objectContaining({ code: "BAD_ADDRESS" }),
			);
		},
	);

	it.each(["\u{10400}ser", "Owner\u034f", "Owner\u115f", "Üser", '"Owner"'])(
		"retains the MIME ASCII local-part policy: %s",
		(local) => {
			expect(() => canonicalAddress(`${local}@example.test`)).toThrowError(
				expect.objectContaining({ code: "BAD_ADDRESS" }),
			);
		},
	);

	it.each([
		["Owner@EXAMPLE.test", "Owner@example.test"],
		["Owner@BÜCHER.test", "Owner@xn--bcher-kva.test"],
		["Owner/label?value@BÜCHER.test", "Owner/label?value@xn--bcher-kva.test"],
	])("preserves supported local parts and IDNA: %s", (input, expected) => {
		const actual = canonicalAddress(input);
		expect(actual).toBe(expected);
		expect(EmailAddress.safeParse(actual).success).toBe(true);
	});

	it("accepts an exact 64-byte local part and 254-byte canonical address", () => {
		const local = "Ab".repeat(32);
		const labels = ["A".repeat(63), "b".repeat(63), "c".repeat(56)];
		const input = `${local}@${labels.join(".")}.TEST`;
		const expected = `${local}@${labels.join(".").toLowerCase()}.test`;
		expect(Buffer.byteLength(local)).toBe(64);
		expect(Buffer.byteLength(expected)).toBe(254);
		expect(canonicalAddress(input)).toBe(expected);
		expect(normalizeAddresses([input, expected])).toEqual([expected]);

		const oversized = `${local}@${labels.join(".")}x.TEST`;
		expect(Buffer.byteLength(oversized)).toBe(255);
		expect(() => canonicalAddress(oversized)).toThrowError(
			expect.objectContaining({ code: "BAD_ADDRESS" }),
		);
	});

	it.each(["x".repeat(65), `${"x".repeat(63)}.x`])(
		"retains the MIME local-part byte bound",
		(local) => {
			expect(() => canonicalAddress(`${local}@example.test`)).toThrowError(
				expect.objectContaining({ code: "BAD_ADDRESS" }),
			);
		},
	);
});

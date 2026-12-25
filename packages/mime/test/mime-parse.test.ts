import { describe, expect, it } from "vitest";
import { decodeHeader, parseMailboxes, parseMessage, parseParams } from "./mime-parse.ts";

describe("independent MIME parameter parsing", () => {
	it("keeps quoted semicolons in the attachment filename read from a message", () => {
		const message = parseMessage(
			Buffer.from(
				"Content-Type: text/plain\r\n" +
					'Content-Disposition: attachment; filename="quarter;final.txt"; size=4\r\n' +
					"\r\nnote",
			),
		);
		expect(message.filename).toBe("quarter;final.txt");
	});

	it("keeps escaped quotes inside parameters and reads the next parameter", () => {
		const parsed = parseParams('attachment; filename="say \\"hi; again\\".txt"; size=12');
		expect(parsed).toEqual({
			type: "attachment",
			params: { filename: 'say "hi; again".txt', size: "12" },
		});
	});

	it("decodes only the marked sections of a parameter in several parts", () => {
		const { params } = parseParams(
			"attachment; a*0*=utf-8''%C3%A4; a*1=\"it's '%41'\"; b*0=\"x'y'%41\"; b*1*=%42",
		);
		expect(params).toEqual({ a: "\u00e4it's '%41'", b: "x'y'%41B" });
	});

	it("doesn't guess UTF-8 where a parameter names no charset", () => {
		const { params } = parseParams("attachment; a*0*=%C3%A4; b*=''%C3%A4; c*=utf-8''%C3%A4");
		expect(params).toEqual({ a: "\u00c3\u00a4", b: "\u00c3\u00a4", c: "\u00e4" });
	});
});

describe("independent header reading", () => {
	it("keeps a U+FEFF in front and drops white space only between two encoded words", () => {
		expect(decodeHeader("=?utf-8?q?=EF=BB=BFa?= b  =?utf-8?q?c?=\t=?utf-8?q?d?= ?= =?")).toBe(
			"\ufeffa b  cd ?= =?",
		);
	});

	it("reads quoted, encoded and missing names of a mailbox list", () => {
		expect(
			parseMailboxes(
				'"Doe, \\"J\\" =?utf-8?q?x?=" <j@example.test>, =?utf-8?q?Zo=C3=AB?= A <z@example.test>, b@example.test',
			),
		).toEqual([
			{ name: 'Doe, "J" =?utf-8?q?x?=', address: "j@example.test" },
			{ name: "Zo\u00eb A", address: "z@example.test" },
			{ name: "", address: "b@example.test" },
		]);
	});

	it.each(["", "a@b.test c@d.test", "a@b.test,", "A <a@b.test", '"A" a@b.test', "A, B <a@b.test>"])(
		"doesn't take %j for a mailbox list",
		(value) => {
			expect(() => parseMailboxes(value)).toThrow("not a mailbox list");
		},
	);
});

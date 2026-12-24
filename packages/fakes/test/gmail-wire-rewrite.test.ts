import { describe, expect, it } from "vitest";
import { rewrite } from "../src/gmail/wire.ts";

describe("Gmail fixture header rewrite", () => {
	it("preserves non-ASCII header bytes and the binary body of an offset view", () => {
		const original = Buffer.from(
			"Date: original\r\nSubject: caf\xe9\r\n continuation\r\nDATE: duplicate\r\n\r\n",
			"latin1",
		);
		const body = Buffer.from([0, 255, 13, 10, 13, 10, 128]);
		const storage = Buffer.concat([Buffer.from("prefix"), original, body, Buffer.from("suffix")]);
		const raw = new Uint8Array(
			storage.buffer,
			storage.byteOffset + "prefix".length,
			original.length + body.length,
		);

		const rewritten = rewrite(raw, { date: "replacement", messageId: "<fixture@example.invalid>" });
		const expected = Buffer.from(
			"Date: replacement\r\nSubject: caf\xe9\r\n continuation\r\n" +
				"Message-ID: <fixture@example.invalid>\r\n\r\n",
			"latin1",
		);
		expect(Buffer.from(rewritten)).toEqual(Buffer.concat([expected, body]));
		expect(Buffer.from(raw)).toEqual(Buffer.concat([original, body]));

		raw.fill(0);
		expect(Buffer.from(rewritten)).toEqual(Buffer.concat([expected, body]));
	});
});

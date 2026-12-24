import { describe, expect, it } from "vitest";
import { parseMessage, parseParams } from "./mime-parse.ts";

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
});

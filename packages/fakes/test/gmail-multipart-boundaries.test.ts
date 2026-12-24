import { describe, expect, it } from "vitest";
import { GmailInputError, upload } from "../src/gmail/wire.ts";

const boundary = "dytest-mail-boundary";
const delimiter = `--${boundary}`;
const contentType = `multipart/related; boundary=${boundary}`;
const raw = Buffer.concat([
	Buffer.from("Subject: DYTEST message\r\n\r\nBody with trailing space and tab \t\r\n"),
	Buffer.from([0x80, 0xff]),
]);

function multipart(opening: string, intermediate: string, closing: string): Buffer {
	return Buffer.concat([
		Buffer.from(
			`${opening}Content-Type: application/json\r\n\r\n{"threadId":"dytest-thread"}\r\n` +
				`${intermediate}Content-Type: message/rfc822\r\n\r\n`,
		),
		raw,
		Buffer.from(`\r\n${closing}`),
	]);
}

const next = `${delimiter}\r\n`;
const close = `${delimiter}--`;

describe("FakeGmail multipart upload delimiters", () => {
	it.each([close, `${close}\r\n`])("preserves bytes with closing delimiter %j", (closing) => {
		expect(upload(multipart(next, next, closing), contentType)).toEqual({
			raw,
			threadId: "dytest-thread",
		});
	});

	it.each([
		["an opening delimiter with extra text", `${delimiter}-extra\r\n`, next, close],
		["an intermediate delimiter with extra text", next, `${delimiter}-extra\r\n`, close],
		["a bare LF on an intermediate delimiter", next, `${delimiter}\n`, close],
		["a closing delimiter with extra text", next, next, `${close}extra`],
	])("refuses %s", (_label, opening, intermediate, closing) => {
		expect(() => upload(multipart(opening, intermediate, closing), contentType)).toThrow(
			GmailInputError,
		);
	});
});

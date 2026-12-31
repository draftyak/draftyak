import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ContentError } from "../src/limits.ts";
import { parseMail } from "../src/mail.ts";
import { mailAttachmentCore } from "../src/mail-parser.ts";
import { attachmentInWorker, parseMailInWorker } from "../src/worker.ts";

const evidence = { provider: "generic", ownerAddresses: ["owner@synthetic.invalid"] } as const;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const binary = Uint8Array.from({ length: 4099 }, (_, index) => (index * 7) % 256);
const latin = Buffer.from("DYTEST caf\u00e9\r\nsecond line\r\n", "latin1");
const forwarded = [
	"From: inner@synthetic.invalid",
	"Subject: DYTEST inner",
	"MIME-Version: 1.0",
	"Content-Type: multipart/mixed; boundary=inner",
	"",
	"--inner",
	"Content-Type: application/octet-stream",
	"Content-Disposition: attachment; filename=inner.bin",
	"",
	"DYTEST inner file",
	"--inner--",
	"",
].join("\r\n");
const file = (name: string, type: string, encoding: string, body: string | Uint8Array): Buffer =>
	Buffer.concat([
		Buffer.from(
			[
				"--outer",
				`Content-Type: ${type}`,
				`Content-Disposition: attachment; filename="${name}"`,
				`Content-Transfer-Encoding: ${encoding}`,
				"",
				"",
			].join("\r\n"),
		),
		Buffer.from(body),
		Buffer.from("\r\n"),
	]);
const base64 = Buffer.from(binary).toString("base64").replace(/.{76}/g, "$&\r\n");
const raw = Buffer.concat([
	Buffer.from(
		[
			"From: sender@synthetic.invalid",
			"To: owner@synthetic.invalid",
			"Subject: DYTEST files",
			"MIME-Version: 1.0",
			"Content-Type: multipart/mixed; boundary=outer",
			"",
			"--outer",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"DYTEST body",
			"",
		].join("\r\n"),
	),
	file("binary.bin", "application/octet-stream", "base64", base64),
	file("latin.txt", "text/plain; charset=iso-8859-1", "8bit", latin),
	file("forwarded.eml", "message/rfc822", "7bit", forwarded),
	file("empty.bin", "application/octet-stream", "base64", ""),
	file("copy.bin", "application/octet-stream", "base64", base64),
	Buffer.from("--outer--\r\n"),
]);

describe("one attachment of a mail", () => {
	it("gives the bytes of every file that the mail's list names, in every encoding", async () => {
		const { attachments } = await parseMail(raw, evidence);
		expect(attachments.map(({ filename }) => filename)).toEqual([
			"binary.bin",
			"latin.txt",
			"forwarded.eml",
			"empty.bin",
			"copy.bin",
		]);
		for (const listed of attachments) {
			const bytes = await mailAttachmentCore(raw, listed.sha256);
			expect([bytes.byteLength, sha256(bytes)], listed.filename).toEqual([
				listed.size,
				listed.sha256,
			]);
		}
		expect(await mailAttachmentCore(raw, sha256(binary))).toEqual(binary);
		expect(attachments[4]?.sha256).toBe(attachments[0]?.sha256);
		expect(attachments[3]).toMatchObject({ size: 0, sha256: sha256(new Uint8Array()) });
	});

	it("knows no file by another hash, the mail's own and the text's included", async () => {
		for (const other of ["0".repeat(64), sha256(raw), sha256(Buffer.from("DYTEST body"))])
			await expect(mailAttachmentCore(raw, other)).rejects.toMatchObject({
				code: "INVALID_INPUT",
			});
		await expect(mailAttachmentCore(new Uint8Array(), sha256(binary))).rejects.toBeInstanceOf(
			ContentError,
		);
	});

	it("takes it out in a worker that leaves the caller's mail as it is", async () => {
		const before = sha256(raw);
		const [listed] = (await parseMailInWorker(raw, evidence)).attachments;
		if (!listed) throw new Error("DYTEST the mail lists no file");
		const bytes = await attachmentInWorker(raw, listed.sha256);
		expect(bytes).toEqual(binary);
		expect(bytes.buffer.byteLength).toBe(binary.byteLength);
		expect(await attachmentInWorker(raw, sha256(new Uint8Array()))).toEqual(new Uint8Array());
		expect(sha256(raw)).toBe(before);
		await expect(attachmentInWorker(raw, "0".repeat(64))).rejects.toMatchObject({
			code: "INVALID_INPUT",
		});
	});
});

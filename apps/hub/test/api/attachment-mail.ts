import { createHash } from "node:crypto";

export const sha256 = (bytes: Uint8Array): string =>
	createHash("sha256").update(bytes).digest("hex");

/** A file of this length that no other seed below 251 gives. */
export function fileOf(length: number, seed: number): Uint8Array {
	const file = new Uint8Array(length);
	for (let index = 0; index < length; index++) file[index] = (index * 31 + seed) % 251;
	return file;
}

/** A mail with these files, in base64 as mail programs send them. */
export function mailWithFiles(files: readonly Uint8Array[]): Uint8Array {
	return Buffer.concat([
		Buffer.from(
			[
				"From: Sender <sender@example.invalid>",
				"To: dytest-owner@example.invalid",
				"Subject: DYTEST files",
				"MIME-Version: 1.0",
				"Content-Type: multipart/mixed; boundary=files",
				"",
				"--files",
				"Content-Type: text/plain; charset=UTF-8",
				"",
				"DYTEST with files",
				"",
			].join("\r\n"),
		),
		...files.flatMap((file, index) => [
			Buffer.from(
				[
					"--files",
					"Content-Type: application/octet-stream",
					`Content-Disposition: attachment; filename="dytest-${index}.bin"`,
					"Content-Transfer-Encoding: base64",
					"",
					"",
				].join("\r\n"),
			),
			Buffer.from(`${Buffer.from(file).toString("base64").replace(/.{76}/g, "$&\r\n")}\r\n`),
		]),
		Buffer.from("--files--\r\n"),
	]);
}

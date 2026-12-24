import { expect, it } from "vitest";
import { afterData, zip } from "./archives.ts";

it.each(["", "fixture comment"])("keeps the ZIP offsets correct with comment %j", (text) => {
	const data = Buffer.from("fixture preamble\n");
	const comment = Buffer.from(text);
	const archive = zip(
		[
			{ name: "first.txt", data: "first" },
			{ name: "second.txt", data: "second" },
		],
		comment,
	);
	const footer = archive.length - 22 - comment.length;
	const directory = archive.readUInt32LE(footer + 16);
	const second = directory + 46 + Buffer.byteLength("first.txt");

	expect(afterData(data, archive, false)).toEqual(Buffer.concat([data, archive]));
	const counted = afterData(data, archive, true);
	expect(counted.subarray(0, data.length)).toEqual(data);
	expect(counted.readUInt32LE(footer + data.length + 16)).toBe(directory + data.length);
	expect(counted.readUInt32LE(directory + data.length + 42)).toBe(data.length);
	expect(counted.readUInt32LE(second + data.length + 42)).toBe(
		archive.readUInt32LE(second + 42) + data.length,
	);
	expect(counted.subarray(footer + data.length + 22)).toEqual(comment);
});

import { expect, it } from "vitest";
import { tar } from "./archives.ts";

it.each([
	["LICENSE", "LICENSE", ""],
	["/LICENSE", "/LICENSE", ""],
	["folder/LICENSE", "LICENSE", "folder"],
])("stores %s as the ustar name %j with the prefix %j", (name, stored, prefix) => {
	const header = tar([{ name, via: "prefix" }]).toString("latin1", 0, 512);
	const fields = [header.slice(0, 100), header.slice(345, 500)];
	expect(fields.map((field) => field.split("\0")[0])).toEqual([stored, prefix]);
});

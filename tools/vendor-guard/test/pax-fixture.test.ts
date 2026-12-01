import { expect, it } from "vitest";
import { paxData } from "./archives.ts";

it("counts UTF-8 bytes in each PAX fixture record", () => {
	expect(paxData({ path: "café.txt", comment: "x" })).toBe("18 path=café.txt\n13 comment=x\n");
});

it("includes the full length prefix when it gains a digit", () => {
	expect(paxData({ x: "aaaaa" })).toBe("11 x=aaaaa\n");
});

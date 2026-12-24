import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = new URL("../src/", import.meta.url);
const hub = new URL("../../../apps/hub/src/plugins/broker/blob/", import.meta.url);

// The hub keeps its own copy of these files, so a change to one copy belongs in both.
it.each(readdirSync(source))("%s and the hub's copy of it are the same", (name) => {
	const own = readFileSync(new URL(name, source), "utf8");
	expect(readFileSync(new URL(name, hub), "utf8")).toBe(own);
});

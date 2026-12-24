import path from "node:path";
import { expect, it } from "vitest";
import { CONNECTING, loadReport } from "../../hub/test/kernel/module-load.ts";

// The hub's own tests only import the connecting file; the call that loads this package runs here.

it("is loaded only by the hub's call, and that starts, opens and reads nothing", () => {
	const { imported, loaded, ...did } = loadReport("loadComposition", CONNECTING);
	expect(imported).toEqual([CONNECTING]);
	expect(loaded).toContain(path.resolve(import.meta.dirname, "../src/compose.ts"));
	expect(did).toEqual({ started: [], opened: [], variables: [] });
}, 120_000);

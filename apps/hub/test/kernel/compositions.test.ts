import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { reservedPath } from "../../../../reserved-tests.ts";
import { CONNECTING, HUB_SOURCE, loadReport } from "./module-load.ts";

// These cases only import: the module's own tests make the call that loads it.

it("loads nothing when the connecting file is imported", () => {
	expect(loadReport(undefined, CONNECTING)).toMatchObject({ imported: [CONNECTING], loaded: [] });
}, 120_000);

it("loads the module neither with the hub's modules nor by its entry before the key arrives", () => {
	const entry = path.join(HUB_SOURCE, "hub.ts");
	const { imported, loaded } = loadReport(undefined, path.join(HUB_SOURCE, "index.ts"), entry);
	expect(imported).toEqual(expect.arrayContaining([entry, CONNECTING]));
	expect([...imported, ...loaded].filter((file) => reservedPath(file))).toEqual([]);
}, 120_000);

it("would show a module that starts, opens or reads something", () => {
	const folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-compositions-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const connecting = path.join(folder, "connecting.mjs");
	writeFileSync(connecting, 'export const load = () => import("./busy.mjs");');
	writeFileSync(
		path.join(folder, "busy.mjs"),
		`import { readFileSync } from "node:fs";
		import { createServer } from "node:net";
		readFileSync(new URL("connecting.mjs", import.meta.url));
		setTimeout(() => {}, 1);
		createServer().listen(0, "127.0.0.1").unref();
		void process.env.DYTEST_VARIABLE;`,
	);
	const { loaded, started, opened, variables } = loadReport("load", connecting);
	expect(loaded.map((file) => path.basename(file))).toEqual(["busy.mjs"]);
	expect(started).toEqual(expect.arrayContaining(["Timeout", "TCPSERVERWRAP"]));
	expect(opened).toEqual(["readFileSync"]);
	expect(variables).toEqual(["DYTEST_VARIABLE"]);
}, 120_000);

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CHILD = path.join(import.meta.dirname, "fixtures/module-load-child.ts");
export const HUB_SOURCE: string = path.resolve(import.meta.dirname, "../../src");
/** The one file that connects the hub to its optional module. */
export const CONNECTING: string = path.join(HUB_SOURCE, "kernel/compositions.ts");

export interface LoadReport {
	/** The files that the imports loaded, then those that the call did. */
	readonly imported: readonly string[];
	readonly loaded: readonly string[];
	/** What the called code did by itself: resources of Node, uses of node:fs, variables read. */
	readonly started: readonly string[];
	readonly opened: readonly string[];
	readonly variables: readonly string[];
}

/** Imports the modules in a new process, then calls one function of the last, if one is named. */
export function loadReport(called: string | undefined, ...modules: readonly string[]): LoadReport {
	const folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-module-load-"));
	const report = path.join(folder, "report.json");
	const env: NodeJS.ProcessEnv = {};
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	const urls = modules.map((file) => pathToFileURL(file).href);
	try {
		spawnSync(process.execPath, ["--disable-sigusr1", CHILD, report, called ?? "", ...urls], {
			env,
			stdio: "ignore",
			timeout: 100_000,
			windowsHide: true,
		});
		return JSON.parse(readFileSync(report, "utf8")) as LoadReport;
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

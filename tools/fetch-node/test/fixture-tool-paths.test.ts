import path from "node:path";
import { expect, it } from "vitest";
import { fixtureToolPaths } from "./fixture-tool-paths.ts";

const windows = process.platform === "win32";
const signingTool = windows ? "gpg.exe" : "gpg";
const cleanupTool = windows ? "gpgconf.exe" : "gpgconf";

it("bases explicit relative tool paths on the caller's directory", () => {
	const input = `.${path.sep}fixture tools${path.sep}${signingTool}`;
	expect(fixtureToolPaths(input)).toEqual({
		gpg: path.resolve(input),
		gpgconf: path.resolve("fixture tools", cleanupTool),
	});
});

it("leaves bare tool names on PATH", () => {
	expect(fixtureToolPaths(signingTool)).toEqual({ gpg: signingTool, gpgconf: cleanupTool });
});

it.runIf(windows).each(["/", "\\"])("anchors %s-rooted paths to the current drive", (sep) => {
	const input = `${sep}tools${sep}gpg.exe`;
	const expected = path.resolve(input);
	const cleanup = path.resolve(`${sep}tools${sep}${cleanupTool}`);
	expect(fixtureToolPaths(input)).toEqual({ gpg: expected, gpgconf: cleanup });
});

it.runIf(windows)("retains fully-qualified UNC and forward-slash drive paths", () => {
	const unc = "\\\\server\\share\\gpg.exe";
	const drive = "C:/tools/gpg.exe";
	expect(fixtureToolPaths(unc)).toEqual({
		gpg: unc,
		gpgconf: path.join(path.dirname(unc), cleanupTool),
	});
	expect(fixtureToolPaths(drive)).toEqual({
		gpg: drive,
		gpgconf: path.join(path.dirname(drive), cleanupTool),
	});
});

it("retains explicit absolute tool paths", () => {
	const input = path.resolve("fixture tools", signingTool);
	expect(fixtureToolPaths(input)).toEqual({
		gpg: input,
		gpgconf: path.join(path.dirname(input), cleanupTool),
	});
});

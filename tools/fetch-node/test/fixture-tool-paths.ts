import path from "node:path";

/** Anchor explicit relative executable paths before invoking tools in the fixture scratch directory. */
export function fixtureToolPaths(command: string): { gpg: string; gpgconf: string } {
	const relative = !path.isAbsolute(command) && path.basename(command) !== command;
	const rooted = process.platform === "win32" && path.parse(command).root.length === 1;
	const gpg = relative || rooted ? path.resolve(command) : command;
	const cleanup = process.platform === "win32" ? "gpgconf.exe" : "gpgconf";
	return { gpg, gpgconf: path.join(path.dirname(gpg), cleanup) };
}

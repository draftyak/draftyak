import * as imports from "../lib/imports.ts";

export type Scanner = typeof imports;

// What the gate's scanner, or a copy of it with one change, refuses of a module's text: "open" for a
// text it can't read to its end, and "call:why" for each use it can't place.
export function refusals(text: string, file = "a.mts", scanner: Scanner = imports): string[] {
	const esm = !/\.c[jt]s$/.test(file);
	const { open, unplaced } = scanner.scanModule(text, { ...scanner.moduleOptions(file), esm });
	return [...(open ? ["open"] : []), ...unplaced.map(({ call, why }) => `${call}:${why}`)];
}

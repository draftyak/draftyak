import { existsSync, lstatSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { noDotComponents, noLinks } from "../../bundle-hub/src/inventory.ts";

/** An existing folder as the disk spells it. The file readers refuse other spellings, even c:\. */
function realFolder(value: string, refusal: string): string {
	try {
		noLinks(value);
		if (lstatSync(value).isDirectory()) return realpathSync.native(value);
	} catch (error) {
		// Only the system's own errors have a code, and they name the whole path.
		if (!(error instanceof Error && "code" in error)) throw error;
	}
	throw new Error(refusal);
}

export const stageFolder = (value: string): string =>
	realFolder(value, "--stage must be an existing folder");

export function newFolder(value: string): string {
	noDotComponents(value);
	const folder = path.resolve(value);
	const refusal = "--out must be a new folder in an existing one";
	const parent = realFolder(path.dirname(folder), refusal);
	if (existsSync(folder)) throw new Error(refusal);
	return path.join(parent, path.basename(folder));
}

export function assertOutside(stage: string, out: string): void {
	const relative = path.relative(stage, out);
	if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
		throw new Error("--out must not be inside the stage");
}

/**
 * Has `make` fill a private folder and gives the folder it returns the name `out`. Whatever
 * happens, nothing else stays behind.
 */
export async function publish<Result>(
	out: string,
	make: (work: string) => Promise<{ readonly folder: string; readonly result: Result }>,
): Promise<Result> {
	const work = mkdtempSync(path.join(path.dirname(out), ".installers-"));
	try {
		const { folder, result } = await make(work);
		if (existsSync(out)) throw new Error("--out appeared during the build");
		renameSync(folder, out);
		return result;
	} finally {
		rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

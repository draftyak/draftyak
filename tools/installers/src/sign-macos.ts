import path from "node:path";
import { regularBytes } from "../../bundle-hub/src/inventory.ts";
import { RESOURCE_FOLDER } from "./overlay.ts";
import { checkStage, recordSigned, type Stage } from "./stage.ts";

export const CODESIGN = "/usr/bin/codesign";
// Mach-O files for one processor in either byte order, then universal ones.
const MACH_O: ReadonlySet<string> = new Set([
	"cffaedfe",
	"cefaedfe",
	"feedfacf",
	"feedface",
	"cafebabe",
	"cafebabf",
]);

/** Runs codesign and rejects unless it succeeds. */
export type Codesign = (args: readonly string[]) => Promise<void>;

/** The stage's native files by content, whatever their names. Node keeps its official signature. */
export function nestedNativeFiles(stage: Stage): readonly string[] {
	return stage.files
		.map((row) => row.path)
		.filter((file) => file !== stage.node.path)
		.filter((file) =>
			MACH_O.has(regularBytes(path.join(stage.root, file)).subarray(0, 4).toString("hex")),
		);
}

/**
 * Signs the nested files of a private copy and records their new bytes. The release manifest lists
 * the bytes, so it comes after this. The signatures are ad hoc and need no credential.
 */
export async function signNested(copy: Stage, codesign: Codesign): Promise<Stage> {
	const nested = nestedNativeFiles(copy);
	for (const file of nested)
		await codesign(["--force", "--sign", "-", "--timestamp=none", path.join(copy.root, file)]);
	return recordSigned(copy, nested);
}

/** Checks the app that the bundler made and signed: it holds exactly the stage it was given. */
export async function checkApp(stage: Stage, app: string, codesign: Codesign): Promise<void> {
	const packaged = path.join(app, "Contents", "Resources", RESOURCE_FOLDER);
	const found = checkStage(packaged, stage.target, true);
	const bytes = ({ inventorySha256, release }: Stage): string =>
		[inventorySha256, ...release.map((row) => row.sha256)].join();
	if (bytes(found) !== bytes(stage)) throw new Error("the app does not hold the signed stage");
	for (const file of [...nestedNativeFiles(stage), stage.node.path])
		await codesign(["--verify", "--strict", path.join(packaged, file)]);
	await codesign(["--verify", "--deep", "--strict", app]);
}

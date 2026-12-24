import path from "node:path";
import { digest, regularBytes } from "../../bundle-hub/src/inventory.ts";
import { RESOURCE_FOLDER } from "./overlay.ts";
import type { Stage } from "./stage.ts";

const CODESIGN = "/usr/bin/codesign";
// Mach-O files for one processor in either byte order, then universal ones.
const MACH_O: ReadonlySet<string> = new Set([
	"cffaedfe",
	"cefaedfe",
	"feedfacf",
	"feedface",
	"cafebabe",
	"cafebabf",
]);

/** The stage's native files by content, whatever their names. Node keeps its official signature. */
export function nestedNativeFiles(stage: Stage): readonly string[] {
	return stage.files
		.map((row) => row.path)
		.filter((file) => file !== stage.node.path)
		.filter((file) =>
			MACH_O.has(regularBytes(path.join(stage.root, file)).subarray(0, 4).toString("hex")),
		);
}

export type SigningStep =
	| { readonly kind: "remember"; readonly file: string }
	| { readonly kind: "codesign"; readonly args: readonly string[] }
	| { readonly kind: "bundle" }
	| { readonly kind: "unchanged"; readonly file: string };

export interface SigningInput {
	/** The private copy of the stage. */
	readonly stage: string;
	readonly node: string;
	readonly nested: readonly string[];
	/** The app folder the bundler will write. */
	readonly app: string;
}

/**
 * An app's signature seals the files inside it, so nested files are signed first, in the stage
 * copy, and nothing is signed after the app. Every signature is ad hoc and needs no credential.
 */
export function signingPlan({ stage, node, nested, app }: SigningInput): readonly SigningStep[] {
	const packaged = path.join(app, "Contents", "Resources", RESOURCE_FOLDER);
	const codesign = (...args: string[]): SigningStep => ({ kind: "codesign", args });
	return [
		{ kind: "remember", file: path.join(stage, node) },
		...nested.map((file) =>
			codesign("--force", "--sign", "-", "--timestamp=none", path.join(stage, file)),
		),
		{ kind: "bundle" },
		{ kind: "unchanged", file: path.join(packaged, node) },
		...[...nested, node].map((file) => codesign("--verify", "--strict", path.join(packaged, file))),
		codesign("--verify", "--deep", "--strict", app),
	];
}

export interface SigningDeps {
	/** Runs one program and rejects unless it succeeds. */
	readonly run: (command: string, args: readonly string[]) => Promise<void>;
	/** Has the bundler put the stage copy into the app and sign the app. */
	readonly bundle: () => Promise<void>;
}

export async function runSigningPlan(
	plan: readonly SigningStep[],
	deps: SigningDeps,
): Promise<void> {
	let official: string | undefined;
	for (const step of plan) {
		if (step.kind === "remember") official = digest(regularBytes(step.file));
		else if (step.kind === "codesign") await deps.run(CODESIGN, step.args);
		else if (step.kind === "bundle") await deps.bundle();
		else if (digest(regularBytes(step.file)) !== official)
			throw new Error("the app does not hold the official Node of the stage");
	}
}

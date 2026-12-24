import { noInstallScripts } from "./install-scripts.ts";
import { fields, object, strictJson } from "./integrity.ts";

/** The files beside one bundle.json: a staged tree, or the package inside an npm archive. */
export interface NativePayload {
	readonly files: readonly string[];
	readonly read: (file: string) => Buffer;
}

export interface NativeProblem {
	readonly reason: string;
	readonly file: string;
}

const NATIVE_NAME = "better-sqlite3-multiple-ciphers";
const NATIVE_VERSION = "13.0.3";
export const PREBUILDS = "native/prebuilds/";

/**
 * What is wrong with the native package a bundle.json declares, and with its files. `selected`
 * names the one build the bundle may ship, such as win32-x64.
 */
export function nativeProblems(
	declared: unknown,
	selected: string,
	{ files, read }: NativePayload,
): readonly NativeProblem[] {
	const problems: NativeProblem[] = [];
	/** A rule holds only if it can be read. */
	const rule = (reason: string, file: string, holds: () => boolean): boolean => {
		try {
			if (holds()) return true;
		} catch {}
		problems.push({ reason, file });
		return false;
	};
	const build = `${PREBUILDS}${selected}.node`;
	rule("native package is not the reviewed one", "bundle.json", () => {
		const native = object(declared);
		fields(native, ["name", "version", "integrity", "main", "bindings"]);
		return (
			native.name === NATIVE_NAME &&
			native.version === NATIVE_VERSION &&
			native.main === "native/lib/index.js" &&
			typeof native.integrity === "string" &&
			/^sha512-[A-Za-z0-9+/]{86}==$/.test(native.integrity)
		);
	});
	rule("native binding is not the selected target's", "bundle.json", () => {
		const bindings = object(object(declared).bindings);
		return Object.keys(bindings).length === 1 && bindings[selected] === build;
	});
	for (const file of files)
		if (file.startsWith(PREBUILDS) && file !== build)
			problems.push({ reason: "native build other than the selected one", file });
	rule("the target's native build is missing or empty", build, () => read(build).length > 0);
	const main = "native/lib/index.js";
	rule("native entry file is missing or empty", main, () => read(main).length > 0);
	const metadata = "native/package.json";
	const named = rule(
		"native package metadata is unreadable or names another package",
		metadata,
		() => {
			const row = strictJson(read(metadata), metadata);
			return (
				row.name === NATIVE_NAME && row.version === NATIVE_VERSION && row.main === "lib/index.js"
			);
		},
	);
	if (named)
		rule("native package runs an install script", metadata, () => {
			noInstallScripts(strictJson(read(metadata), metadata), metadata);
			return true;
		});
	const recipe = "native/binding.gyp";
	rule("native package is not built for N-API 10", recipe, () =>
		/\bNAPI_VERSION=10\b/.test(read(recipe).toString("utf8")),
	);
	return problems;
}

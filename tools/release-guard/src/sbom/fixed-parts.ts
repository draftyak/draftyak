import path from "node:path";
import type { NpmComponent } from "./collect-npm.ts";
import { message, object, purl, readBytes, readJson, type Target, text } from "./input.ts";
import { type Component, type LicenseText, licenseText } from "./licenses.ts";

// What bundle.json says about the staged tree.
interface Stage {
	readonly version: string;
	readonly target: Target;
	readonly node: { readonly version: string; readonly license: LicenseText };
	readonly native: { readonly name: string; readonly version: string; readonly integrity: string };
}

/** Reads the tree that tools/bundle-hub staged. */
export function readStage(folder: string): Stage {
	const bundle = object(readJson(path.join(folder, "bundle.json")), "bundle.json");
	const { platform, arch } = object(bundle.target, "bundle.json: target");
	if (
		(platform !== "win" && platform !== "linux" && platform !== "darwin") ||
		(arch !== "x64" && arch !== "arm64")
	)
		throw new Error("bundle.json: unsupported target");
	const node = object(bundle.node, "bundle.json: node");
	const native = object(bundle.native, "bundle.json: native");
	const license = "LICENSE.node";
	return {
		version: text(bundle.version, "bundle.json: version"),
		target: { platform, arch },
		node: {
			version: text(node.version, "bundle.json: node version"),
			license: licenseText(license, readBytes(path.join(folder, license))),
		},
		native: {
			name: text(native.name, "bundle.json: native name"),
			version: text(native.version, "bundle.json: native version"),
			integrity: text(native.integrity, "bundle.json: native integrity"),
		},
	};
}

/** SQLite and its encryption extension, compiled into the native database module. */
function sqlite(module: NpmComponent): Component[] {
	const header = readBytes(path.join(module.folder, "deps/sqlite3/sqlite3.h")).toString("utf8");
	const read = (pattern: RegExp): string => {
		const value = pattern.exec(header)?.[1];
		if (!value) throw new Error("sqlite3.h does not state its versions and license");
		return value;
	};
	const version = read(/^#define SQLITE_VERSION\s+"([\d.]+)"/m);
	const ciphers = read(/^#define SQLITE3MC_VERSION_STRING\s+"SQLite3 Multiple Ciphers ([\d.]+)"/m);
	const blessing = read(/^\*\* (The author disclaims copyright[\s\S]*?than you give\.)/m);
	return [
		{
			ref: purl("generic", "sqlite", version),
			name: "sqlite",
			version,
			license: "blessing",
			source: module.source,
			texts: [licenseText("sqlite3.h", Buffer.from(blessing.replace(/^\*\* ?/gm, "")))],
		},
		{
			ref: purl("generic", "sqlite3mc", ciphers),
			name: "sqlite3mc",
			version: ciphers,
			license: "MIT",
			source: module.source,
			// The module ships no copy of this license, so overrides.json has to.
			texts: [],
		},
	];
}

/** What ships besides whole packages: Node, and the SQLite code inside the native module. */
export function fixedParts(
	{ node, native }: Stage,
	npm: readonly NpmComponent[],
	problems: string[],
): Component[] {
	const components: Component[] = [
		{
			ref: purl("generic", "node", node.version),
			name: "node",
			version: node.version,
			license: "MIT",
			source: `https://nodejs.org/dist/v${node.version}/node-v${node.version}.tar.gz`,
			texts: [node.license],
		},
	];
	const module = npm.find(
		({ name, version, integrity }) =>
			name === native.name && version === native.version && integrity === native.integrity,
	);
	try {
		if (!module) throw new Error("staged, but not the package that the shipped code is locked to");
		components.push(...sqlite(module));
	} catch (error) {
		problems.push(`${native.name}@${native.version}: ${message(error)}`);
	}
	return components;
}

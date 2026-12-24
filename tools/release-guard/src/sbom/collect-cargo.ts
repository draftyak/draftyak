import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { message, purl, type Target } from "./input.ts";
import { type Component, licenseTexts } from "./licenses.ts";

export interface CargoRoot {
	// The program's Cargo.toml, relative to the repository.
	readonly manifest: string;
	// What the release build enables besides the default features.
	readonly features: readonly string[];
}

// The parts of `cargo metadata --format-version 1` used here.
export interface CargoMetadata {
	readonly packages: readonly {
		readonly id: string;
		readonly name: string;
		readonly version: string;
		readonly license: string | null;
		readonly source: string | null;
		readonly manifest_path: string;
	}[];
	readonly workspace_members: readonly string[];
	readonly resolve: {
		readonly root: string | null;
		readonly nodes: readonly {
			readonly id: string;
			readonly deps: readonly {
				readonly pkg: string;
				readonly dep_kinds: readonly { readonly kind: string | null }[];
			}[];
		}[];
	};
}

const systems = { win: "pc-windows-msvc", linux: "unknown-linux-gnu", darwin: "apple-darwin" };

function cargoMetadata(repo: string, root: CargoRoot, target: Target): CargoMetadata {
	const manifest = path.join(repo, root.manifest);
	const triple = `${target.arch === "x64" ? "x86_64" : "aarch64"}-${systems[target.platform]}`;
	const result = spawnSync(
		"cargo",
		[
			"metadata",
			"--format-version=1",
			"--locked",
			"--offline",
			`--manifest-path=${manifest}`,
			`--features=${root.features.join(",")}`,
			`--filter-platform=${triple}`,
		],
		{
			cwd: path.dirname(manifest),
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			timeout: 120_000,
			windowsHide: true,
		},
	);
	if (result.error) throw new Error(`cargo metadata: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`cargo metadata failed\n${result.stderr.trim()}`);
	return JSON.parse(result.stdout);
}

const cratesIo = "registry+https://github.com/rust-lang/crates.io-index";
const notLinked = new Set<string | null>(["build", "dev"]);

/** The crates.io crates linked into the program, with the macros that write some of its code. */
export function collectCargo(
	repo: string,
	root: CargoRoot,
	target: Target,
	problems: string[],
): Component[] {
	if (!existsSync(path.join(repo, root.manifest))) {
		problems.push(`${root.manifest}: ships, but is not in the repository`);
		return [];
	}
	const { packages, resolve, workspace_members } = cargoMetadata(repo, root, target);
	if (resolve.root === null) throw new Error(`${root.manifest} is a workspace, not a program`);
	const crates = new Map(packages.map((crate) => [crate.id, crate]));
	const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
	const linked = new Set([resolve.root]);
	const components: Component[] = [];
	// A Set also visits what is added to it during the loop.
	for (const id of linked) {
		const crate = crates.get(id);
		const node = nodes.get(id);
		if (!crate || !node) throw new Error(`cargo metadata: no entry for ${id}`);
		for (const { pkg, dep_kinds } of node.deps)
			if (dep_kinds.some(({ kind }) => !notLinked.has(kind))) linked.add(pkg);
		if (workspace_members.includes(id)) continue;
		const { name, version } = crate;
		try {
			if (crate.source !== cratesIo) throw new Error("not from crates.io");
			components.push({
				ref: purl("cargo", name, version),
				name,
				version,
				// Cargo's old form for "or" is a slash.
				license: (crate.license ?? "").replace(/ *\/ */g, " OR "),
				source: `https://static.crates.io/crates/${name}/${version}/download`,
				texts: licenseTexts(path.dirname(crate.manifest_path)),
			});
		} catch (error) {
			problems.push(`${name}@${version}: ${message(error)}`);
		}
	}
	return components;
}

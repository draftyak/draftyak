import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { PILOT_PLUGIN_IDS } from "../../bundle-hub/src/pilot-plugins.ts";
import { guard } from "../src/guard.ts";
import { hash, inventory, object } from "../src/integrity.ts";
import { main } from "../src/notices-cli.ts";
import type { CargoMetadata } from "../src/sbom/collect-cargo.ts";
import { generate, Refusal } from "../src/sbom/generate.ts";
import { licensed, licenseText, licenseTexts, readOverrides } from "../src/sbom/licenses.ts";
import { render } from "../src/sbom/render.ts";

vi.mock("node:child_process", async (original) => ({
	...(await original<typeof import("node:child_process")>()),
	spawnSync: vi.fn(),
}));
const cargo = vi.mocked(spawnSync);
const printed = (stdout: string) => ({
	pid: 1,
	output: [],
	stdout,
	stderr: "",
	status: 0,
	signal: null,
});

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-sbom-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
afterEach(() => {
	vi.restoreAllMocks();
});
let counter = 0;

function put(root: string, file: string, content: string | Uint8Array): void {
	const target = path.join(root, file);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, content);
}

const mit = (holder: string): string => `MIT License

Copyright (c) 2026 ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software, to use it without restriction.

The above copyright notice and this permission notice shall be included in all
copies.
`;
const bsd2 = `Redistribution and use in source and binary forms, with or without
modification, are permitted provided that these conditions are met:

1. Redistributions of source code must retain the above copyright notice.
2. Redistributions in binary form must reproduce the above copyright notice.
`;
const gpl = `GNU GENERAL PUBLIC LICENSE
Version 3, 29 June 2007
`;
const sources = path.resolve(import.meta.dirname, "../src/sbom");
const mpl = readFileSync(path.join(sources, "vendor/MPL-2.0.txt"), "utf8");
const sqliteHeader = `/*
** 2001-09-15
**
** The author disclaims copyright to this source code.  In place of
** a legal notice, here is a blessing:
**
**    May you do good and not evil.
**    May you share freely, never taking more than you give.
*/
#define SQLITE_VERSION        "3.53.4"
#define SQLITE3MC_VERSION_STRING "SQLite3 Multiple Ciphers 2.4.0"
`;

const integrity = `sha512-${"A".repeat(86)}==`;
const native = "better-sqlite3-multiple-ciphers";
const cratesIo = "registry+https://github.com/rust-lang/crates.io-index";
type Row = Record<string, unknown>;

/** A small release: a hub, a desktop program and the tree staged for them. */
function release() {
	const files: Record<string, string | undefined> = {};
	const install = (folder: string, name: string, version: string): void => {
		files[`repo/${folder}/package.json`] = JSON.stringify({ name, version, license: "MIT" });
		files[`repo/${folder}/LICENSE`] = mit(name);
	};
	const hub = "apps/hub/node_modules";
	install("apps/hub", "@draftyak/hub", "0.1.0");
	install("packages/shared", "@draftyak/shared", "0.1.0");
	install("packages/shared/node_modules/parser", "parser", "1.0.0");
	install(`${hub}/@fake/http`, "@fake/http", "2.0.0");
	install(`${hub}/parser`, "parser", "3.0.0");
	install(`${hub}/tiny`, "tiny", "1.0.0");
	install(`${hub}/renamed`, "original", "4.0.0");
	install(`${hub}/builder`, "builder", "1.0.0");
	const watchers = ["watch-win", "watch-mac", "watch-musl", "watch-gnu", "watch-unix"];
	for (const name of watchers) install(`${hub}/${name}`, name, "1.0.0");
	install(`${hub}/${native}`, native, "13.0.3");
	files[`repo/${hub}/${native}/deps/sqlite3/sqlite3.h`] = sqliteHeader;
	files["repo/apps/app/src-tauri/Cargo.toml"] = "";

	const locked = (extra: Row = {}): Row => ({ resolution: { integrity }, ...extra });
	const at = (version: string): Row => ({ specifier: "any", version });
	const lock: Record<"importers" | "packages" | "snapshots", Record<string, Row>> = {
		importers: {
			"apps/hub": {
				dependencies: {
					"@draftyak/shared": at("link:../../packages/shared"),
					"@fake/http": at("2.0.0(parser@3.0.0)"),
					[native]: at("13.0.3"),
					renamed: at("original@4.0.0"),
				},
				optionalDependencies: Object.fromEntries(watchers.map((name) => [name, at("1.0.0")])),
				devDependencies: { builder: at("1.0.0") },
			},
			"packages/shared": {
				dependencies: { "@draftyak/hub": at("link:../../apps/hub"), parser: at("1.0.0") },
			},
		},
		packages: {
			"@fake/http@2.0.0": locked({ engines: { node: ">=20" }, peerDependencies: { parser: "3" } }),
			[`${native}@13.0.3`]: locked(),
			"builder@1.0.0": locked(),
			"original@4.0.0": locked(),
			"parser@1.0.0": locked({ deprecated: "Use version 3: it is\nfaster." }),
			"parser@3.0.0": locked(),
			"tiny@1.0.0": locked(),
			"watch-gnu@1.0.0": locked({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] }),
			"watch-mac@1.0.0": locked({ os: ["darwin"], cpu: ["!x64"] }),
			"watch-musl@1.0.0": locked({ os: ["linux"], cpu: ["x64"], libc: ["musl"] }),
			"watch-unix@1.0.0": locked({ os: ["!win32"] }),
			"watch-win@1.0.0": locked({ os: ["win32"], cpu: ["x64", "arm64"] }),
		},
		snapshots: {
			"@fake/http@2.0.0(parser@3.0.0)": { dependencies: { parser: "3.0.0", tiny: "1.0.0" } },
			[`${native}@13.0.3`]: {},
			"builder@1.0.0": {},
			"original@4.0.0": {},
			"parser@1.0.0": {},
			"parser@3.0.0": { transitivePeerDependencies: ["tiny"] },
			"tiny@1.0.0": { dependencies: { parser: "3.0.0" } },
			"watch-gnu@1.0.0": { optional: true },
			"watch-mac@1.0.0": { optional: true },
			"watch-musl@1.0.0": { optional: true },
			"watch-unix@1.0.0": { optional: true },
			"watch-win@1.0.0": { optional: true },
		},
	};

	// name: [license, source, the kinds of each dependency, version]
	const crates: Record<
		string,
		[string | null, string | null, Record<string, (string | null)[]>, string?]
	> = {
		desktop: [null, null, { linked: [null], engine: [null], derive: [null], linker: ["build"] }],
		engine: [null, null, { codec: ["dev", null], bench: ["dev"] }],
		linked: ["MIT / Apache-2.0", cratesIo, { tls: [null], linker: ["build"] }],
		derive: ["MIT/Apache-2.0", cratesIo, {}],
		tls: ["MIT", cratesIo, {}],
		codec: ["MIT", cratesIo, {}],
		linker: ["MIT", cratesIo, { cc: [null] }],
		cc: ["MIT", cratesIo, {}],
		bench: ["MIT", cratesIo, {}],
	};
	for (const name of Object.keys(crates)) files[`crates/${name}/LICENSE-MIT`] = mit(name);

	files["stage/LICENSE.node"] = mit("Node.js contributors");
	files["vendor/sqlite3mc.txt"] = mit("SQLite3 Multiple Ciphers");
	return {
		files,
		lock,
		lockfileVersion: "9.0",
		crates,
		program: "desktop" as string | null,
		shipped: {
			schemaVersion: 1,
			npm: ["apps/hub"],
			cargo: { manifest: "apps/app/src-tauri/Cargo.toml", features: ["desktop"] },
		} as Row,
		bundle: {
			version: "0.1.0",
			target: { platform: "win", arch: "x64" },
			node: { version: "26.0.0" },
			native: { name: native, version: "13.0.3", integrity },
		} as Row,
		overrides: [
			{
				ref: "pkg:generic/sqlite3mc@2.4.0",
				license: "MIT",
				sha256: hash(Buffer.from(mit("SQLite3 Multiple Ciphers"))),
				file: "sqlite3mc.txt",
				reason: "reviewed",
			},
		] as Row[],
	};
}
type Release = ReturnType<typeof release>;

const written = new Map<string, Release["files"]>();

/**
 * Bring a folder and Cargo's answer to one release. Cases share the folder, and only what differs is
 * written again.
 */
function write(value: Release, folder: string = path.join(base, "shared")) {
	const files: Release["files"] = {
		"repo/pnpm-lock.yaml": stringify({ lockfileVersion: value.lockfileVersion, ...value.lock }),
		"input.json": JSON.stringify(value.shipped),
		"overrides.json": JSON.stringify(value.overrides),
		"stage/bundle.json": JSON.stringify(value.bundle),
		...value.files,
	};
	const before = written.get(folder) ?? {};
	for (const file of Object.keys({ ...before, ...files })) {
		const content = files[file];
		if (content === undefined) rmSync(path.join(folder, file), { force: true });
		else if (content !== before[file]) put(folder, file, content);
	}
	written.set(folder, files);
	const metadata: CargoMetadata = {
		packages: Object.entries(value.crates).map(
			([name, [license, source, , version = "1.0.0"]]) => ({
				id: name,
				name,
				version,
				license,
				source,
				manifest_path: path.join(folder, "crates", name, "Cargo.toml"),
			}),
		),
		workspace_members: ["desktop", "engine"],
		resolve: {
			root: value.program,
			nodes: Object.entries(value.crates).map(([id, [, , dependencies]]) => ({
				id,
				deps: Object.entries(dependencies).map(([pkg, kinds]) => ({
					pkg,
					dep_kinds: kinds.map((kind) => ({ kind })),
				})),
			})),
		},
	};
	cargo.mockReturnValue(printed(JSON.stringify(metadata)));
	return {
		repo: path.join(folder, "repo"),
		stage: path.join(folder, "stage"),
		input: path.join(folder, "input.json"),
		overrides: path.join(folder, "overrides.json"),
	};
}

function run(change: (value: Release) => void = () => {}, folder?: string) {
	const value = release();
	change(value);
	return generate(write(value, folder));
}

interface Listed {
	readonly "bom-ref": string;
	readonly name: string;
	readonly version: string;
	readonly purl: string;
	readonly licenses: readonly unknown[];
	readonly externalReferences: readonly { readonly type: string; readonly url: string }[];
}
const listed = (bom: string): readonly Listed[] => JSON.parse(bom).components;
const refs = (result: { readonly bom: string }): string[] =>
	listed(result.bom).map((component) => component["bom-ref"]);

const npmRefs = [
	"pkg:npm/%40fake/http@2.0.0",
	`pkg:npm/${native}@13.0.3`,
	"pkg:npm/original@4.0.0",
	"pkg:npm/parser@1.0.0",
	"pkg:npm/parser@3.0.0",
	"pkg:npm/tiny@1.0.0",
];
const crateRefs = ["codec", "derive", "linked", "tls"].map((name) => `pkg:cargo/${name}@1.0.0`);
const fixedRefs = [
	"pkg:generic/node@26.0.0",
	"pkg:generic/sqlite3mc@2.4.0",
	"pkg:generic/sqlite@3.53.4",
];

function refusal(change: (value: Release) => void): string {
	try {
		run(change);
	} catch (error) {
		if (error instanceof Refusal) return error.message;
		throw error;
	}
	throw new Error("nothing was refused");
}

describe("what is listed", () => {
	it("has every production version once, the linked crates and the fixed parts, in order", () => {
		expect(refs(run())).toEqual([
			...crateRefs,
			...fixedRefs,
			...npmRefs,
			"pkg:npm/watch-win@1.0.0",
		]);
	});

	it.each([
		["win", "x64", ["watch-win"], "x86_64-pc-windows-msvc"],
		["darwin", "arm64", ["watch-mac", "watch-unix"], "aarch64-apple-darwin"],
		["linux", "x64", ["watch-gnu", "watch-unix"], "x86_64-unknown-linux-gnu"],
	])(
		"has the optional packages and asks for the crates of %s-%s",
		(platform, arch, names, triple) => {
			const value = release();
			value.bundle.target = { platform, arch };
			const options = write(value);
			expect(refs(generate(options)).filter((ref) => ref.includes("npm/watch"))).toEqual(
				names.map((name) => `pkg:npm/${name}@1.0.0`),
			);
			const manifest = path.join(options.repo, "apps/app/src-tauri/Cargo.toml");
			expect(cargo).toHaveBeenLastCalledWith(
				"cargo",
				[
					"metadata",
					"--format-version=1",
					"--locked",
					"--offline",
					`--manifest-path=${manifest}`,
					"--features=desktop",
					`--filter-platform=${triple}`,
				],
				expect.objectContaining({ cwd: path.dirname(manifest) }),
			);
		},
	);

	it("has a package that a second kind of dependency reaches, whatever its system", () => {
		const result = run((value) => {
			value.lock.snapshots["tiny@1.0.0"] = { dependencies: { "watch-mac": "1.0.0" } };
		});
		expect(refs(result)).toContain("pkg:npm/watch-mac@1.0.0");
	});

	it("has an optional package that is for any system", () => {
		const result = run((value) => {
			Object.assign(object(value.lock.packages["watch-mac@1.0.0"]), { os: ["any"], cpu: ["any"] });
		});
		expect(refs(result)).toContain("pkg:npm/watch-mac@1.0.0");
	});

	it("covers every plugin that a release bundles", () => {
		const { npm } = JSON.parse(readFileSync(path.join(sources, "desktop.json"), "utf8"));
		const plugins = npm.filter((folder: string) => folder.startsWith("plugins/"));
		expect(plugins.toSorted()).toEqual(PILOT_PLUGIN_IDS.map((id) => `plugins/${id}`).toSorted());
	});

	it("links each component's exact source, and names no other place", () => {
		const { bom, notices } = run();
		const source = (ref: string) =>
			listed(bom).find((component) => component["bom-ref"] === ref)?.externalReferences;
		for (const [ref, url] of [
			["pkg:cargo/tls@1.0.0", "https://static.crates.io/crates/tls/1.0.0/download"],
			["pkg:npm/%40fake/http@2.0.0", "https://registry.npmjs.org/@fake/http/-/http-2.0.0.tgz"],
			["pkg:generic/node@26.0.0", "https://nodejs.org/dist/v26.0.0/node-v26.0.0.tar.gz"],
		] as const) {
			expect(source(ref)).toEqual([{ type: "distribution", url }]);
			expect(notices).toMatch(`Component: ${ref}\nLicense: `);
			expect(notices).toContain(`\nSource: ${url}\n`);
		}
		for (const text of [bom, notices]) expect(text).not.toContain(path.basename(base));
	});

	it("escapes the plus sign of a version in a package URL", () => {
		const result = run((value) => {
			value.crates.tls = ["MIT", cratesIo, {}, "1.1.8+spec-1.1.0"];
		});
		expect(refs(result)).toContain("pkg:cargo/tls@1.1.8%2Bspec-1.1.0");
	});

	it("reads Cargo's old form for a choice of licenses", () => {
		const { bom, notices } = run();
		const licenses = Object.fromEntries(
			listed(bom).map((component) => [component.name, component.licenses]),
		);
		expect(licenses.derive).toEqual([{ expression: "MIT OR Apache-2.0" }]);
		expect(licenses.linked).toEqual(licenses.derive);
		expect(licenses.tls).toEqual([{ license: { id: "MIT" } }]);
		expect(notices).toContain("Component: pkg:cargo/linked@1.0.0\nLicense: MIT OR Apache-2.0\n");
	});
});

describe("what is refused", () => {
	const http = "repo/apps/hub/node_modules/@fake/http";
	const sqlite = `repo/apps/hub/node_modules/${native}`;
	const relock = (value: Release, key: string, entry: Row): void => {
		value.lock.packages[key] = { ...value.lock.packages[key], ...entry };
	};
	it.each<[string, (value: Release) => void, string]>([
		[
			"a shipped workspace package that is absent",
			(value) => {
				value.shipped.npm = ["apps/hub", "apps/web"];
			},
			"apps/web: ships, but is not a workspace package here",
		],
		[
			"a shipped workspace package without its folder",
			(value) => {
				value.files["repo/packages/shared/package.json"] = undefined;
			},
			"packages/shared: ships, but is not a workspace package here",
		],
		[
			"a desktop program that is absent",
			(value) => {
				value.files["repo/apps/app/src-tauri/Cargo.toml"] = undefined;
			},
			"apps/app/src-tauri/Cargo.toml: ships, but is not in the repository",
		],
		[
			"a package that is not installed",
			(value) => {
				value.files[`${http}/package.json`] = undefined;
			},
			"@fake/http@2.0.0(parser@3.0.0): not installed",
		],
		[
			"another installed version",
			(value) => {
				value.files[`${http}/package.json`] = '{"name":"@fake/http","version":"2.0.1"}';
			},
			"@fake/http@2.0.0(parser@3.0.0): the installed copy is @fake/http@2.0.1",
		],
		[
			"another installed package",
			(value) => {
				value.files[`${http}/package.json`] = '{"name":"@fake/https","version":"2.0.0"}';
			},
			"@fake/http@2.0.0(parser@3.0.0): the installed copy is @fake/https@2.0.0",
		],
		[
			"an installed package.json that isn't JSON, without quoting it",
			(value) => {
				value.files[`${http}/package.json`] = "canary-7f3a91";
			},
			"@fake/http@2.0.0(parser@3.0.0): invalid JSON: package.json",
		],
		[
			"a package from outside the registry",
			(value) => relock(value, "tiny@1.0.0", { resolution: { tarball: "https://example.test/a" } }),
			"tiny@1.0.0: not locked to an npm registry package",
		],
		[
			"a package from outside the registry that has a checksum",
			(value) =>
				relock(value, "tiny@1.0.0", {
					resolution: { integrity, tarball: "https://example.test/a" },
				}),
			"tiny@1.0.0: not locked to an npm registry package",
		],
		[
			"a package with a weak checksum",
			(value) =>
				relock(value, "tiny@1.0.0", { resolution: { integrity: `sha1-${"A".repeat(27)}=` } }),
			"tiny@1.0.0: not locked to an npm registry package",
		],
		[
			"packages inside a package",
			(value) => relock(value, "tiny@1.0.0", { bundledDependencies: ["hidden"] }),
			"tiny@1.0.0: bundles packages that pnpm-lock.yaml does not list",
		],
		[
			"a patched package",
			(value) => {
				const http = object(value.lock.snapshots["@fake/http@2.0.0(parser@3.0.0)"]?.dependencies);
				http.tiny = "1.0.0(patch_hash=abc)";
				value.lock.snapshots["tiny@1.0.0(patch_hash=abc)"] = {};
			},
			"tiny@1.0.0(patch_hash=abc): patched, so it is not the published source",
		],
		[
			"a crate from outside crates.io",
			(value) => {
				value.crates.tls = ["MIT", "git+https://example.test/tls#abc", {}];
			},
			"tls@1.0.0: not from crates.io",
		],
		[
			"a staged database module that the lock file does not name",
			(value) => {
				value.bundle.native = { name: native, version: "13.0.3", integrity: "sha512-other" };
			},
			`${native}@13.0.3: staged, but not the package that the shipped code is locked to`,
		],
		[
			"an SQLite source without its versions",
			(value) => {
				value.files[`${sqlite}/deps/sqlite3/sqlite3.h`] = "/* empty */";
			},
			`${native}@13.0.3: sqlite3.h does not state its versions and license`,
		],
		[
			"a package that declares no license",
			(value) => {
				value.files[`${http}/package.json`] = '{"name":"@fake/http","version":"2.0.0"}';
			},
			"pkg:npm/%40fake/http@2.0.0: declares no license",
		],
		[
			"a crate that declares no license",
			(value) => {
				value.crates.tls = [null, cratesIo, {}];
			},
			"pkg:cargo/tls@1.0.0: declares no license",
		],
		[
			"a package without its license text",
			(value) => {
				value.files[`${http}/LICENSE`] = undefined;
			},
			"pkg:npm/%40fake/http@2.0.0: declares MIT but has no license file at its root",
		],
		[
			"a package whose only license text is in a subfolder",
			(value) => {
				value.files[`${http}/LICENSE`] = undefined;
				value.files[`${http}/src/copied/LICENSE`] = mit("Someone else");
			},
			"pkg:npm/%40fake/http@2.0.0: declares MIT but has no license file at its root",
		],
		[
			"a license that needs a review, with its own text",
			(value) => {
				value.crates.tls = ["MPL-2.0", cratesIo, {}];
				value.files["crates/tls/LICENSE-MIT"] = undefined;
				value.files["crates/tls/LICENSE"] = mpl;
			},
			"pkg:cargo/tls@1.0.0: declares MPL-2.0, which needs a review or isn't what its text says; " +
				'LICENSE says "mozilla public license" and "general public license", which needs a review',
		],
		[
			"copied code whose license asks for more",
			(value) => {
				value.files["crates/tls/vendor/readline/COPYING"] = gpl;
			},
			"pkg:cargo/tls@1.0.0: " +
				'vendor/readline/COPYING says "general public license", which needs a review',
		],
		[
			"a license text that is another license's",
			(value) => {
				value.files["crates/tls/LICENSE-MIT"] = "All rights reserved.\n";
			},
			"pkg:cargo/tls@1.0.0: declares MIT, which needs a review or isn't what its text says",
		],
		[
			"a license text of over 4 MiB",
			(value) => {
				value.files["crates/tls/LICENSE-MIT"] = "x".repeat(4 * 1024 * 1024 + 1);
			},
			"tls@1.0.0: LICENSE-MIT is larger than 4 MiB",
		],
		[
			"every problem at once",
			(value) => {
				value.shipped.npm = ["apps/hub", "apps/web"];
				value.files[`${http}/LICENSE`] = "\n";
				value.crates.tls = ["MIT", null, {}];
			},
			[
				"apps/web: ships, but is not a workspace package here",
				"tls@1.0.0: not from crates.io",
				"pkg:npm/%40fake/http@2.0.0: declares MIT but has no license file at its root",
			].join("\n"),
		],
	])("names %s", (_what, change, message) => {
		expect(refusal(change)).toBe(message);
	});

	it.each<[string, (value: Release) => void, string]>([
		[
			"another lock file version",
			(value) => {
				value.lockfileVersion = "10.0";
			},
			"pnpm-lock.yaml: only lockfileVersion 9.0 is supported",
		],
		[
			"a dependency field it does not know",
			(value) => {
				value.lock.importers["apps/hub"] = { bundled: {} };
			},
			"pnpm-lock.yaml: unsupported field bundled in apps/hub",
		],
		[
			"a dependency without an entry",
			(value) => {
				delete value.lock.snapshots["parser@1.0.0"];
			},
			"pnpm-lock.yaml: no entry for parser@1.0.0",
		],
		[
			"a lock file entry of another shape",
			(value) => {
				value.lock.snapshots["tiny@1.0.0"] = { dependencies: "parser" };
			},
			"pnpm-lock.yaml: dependencies is not a block",
		],
		[
			"a system that isn't in a list",
			(value) => relock(value, "watch-win@1.0.0", { os: "win32" }),
			"pnpm-lock.yaml: os is not a list",
		],
		[
			"a dependency without a version",
			(value) => {
				value.lock.snapshots["tiny@1.0.0"] = { dependencies: { parser: { specifier: "3" } } };
			},
			"pnpm-lock.yaml: no version for parser in tiny@1.0.0",
		],
		[
			"a registry package that links a folder",
			(value) => {
				value.lock.snapshots["tiny@1.0.0"] = { dependencies: { parser: "link:../parser" } };
			},
			"pnpm-lock.yaml: tiny@1.0.0 links parser",
		],
		[
			"a workspace in place of the desktop program",
			(value) => {
				value.program = null;
			},
			"apps/app/src-tauri/Cargo.toml is a workspace, not a program",
		],
		[
			"a crate that Cargo doesn't describe",
			(value) => {
				delete value.crates.tls;
			},
			"cargo metadata: no entry for tls",
		],
		[
			"a Node version that isn't exact",
			(value) => {
				value.bundle.node = { version: "26" };
			},
			"node: 26 is not an exact version",
		],
		[
			"another version of the input",
			(value) => {
				value.shipped.schemaVersion = 2;
			},
			"input.json: schemaVersion must be 1",
		],
		[
			"an input without the desktop program",
			(value) => {
				delete value.shipped.cargo;
			},
			"input.json: cargo is missing",
		],
		[
			"a part that is named twice",
			(value) => {
				value.shipped.npm = ["apps/hub", "apps/hub"];
			},
			"input.json: npm repeats an entry",
		],
		[
			"an unknown field in what ships",
			(value) => {
				value.shipped.optional = ["apps/web"];
			},
			"input.json: unsupported field optional",
		],
		[
			"an empty list of what ships",
			(value) => {
				value.shipped.npm = [];
			},
			"input.json: npm is empty",
		],
		[
			"a target that isn't released",
			(value) => {
				value.bundle.target = { platform: "freebsd", arch: "x64" };
			},
			"bundle.json: unsupported target",
		],
	])("stops at %s", (_what, change, message) => {
		expect(() => run(change)).toThrow(message);
	});

	it("stops with Cargo's own message", () => {
		const options = write(release());
		cargo.mockReturnValue({ ...printed(""), status: 101, stderr: "error: no crate tls\n" });
		expect(() => generate(options)).toThrow("cargo metadata failed\nerror: no crate tls");
		cargo.mockReturnValue({ ...printed(""), error: new Error("spawnSync cargo ENOENT") });
		expect(() => generate(options)).toThrow("cargo metadata: spawnSync cargo ENOENT");
	});
});

describe("reviewed licenses", () => {
	const text = "The terms of tls.\n";
	const reviewed = (value: Release, override: Row = {}): void => {
		value.crates.tls = ["MPL-2.0", cratesIo, {}];
		value.files["crates/tls/LICENSE-MIT"] = undefined;
		value.files["crates/tls/LICENSE"] = text;
		value.overrides.push({
			ref: "pkg:cargo/tls@1.0.0",
			license: "MPL-2.0",
			sha256: hash(Buffer.from(text)),
			reason: "approved",
			...override,
		});
	};

	it("lets an exact version ship under a license that is approved only for it", () => {
		const { bom, notices } = run(reviewed);
		const tls = listed(bom).find(({ name }) => name === "tls");
		expect(tls?.licenses).toEqual([{ license: { id: "MPL-2.0" } }]);
		expect(notices).toContain(
			"Component: pkg:cargo/tls@1.0.0\nLicense: MPL-2.0\nSource: https://static.crates.io/crates/tls/1.0.0/download\n",
		);
		expect(notices).toContain("\n  The terms of tls.\n");
	});

	it("names a license outside SPDX's list by an expression", () => {
		const { bom } = run((value) => reviewed(value, { license: "LicenseRef-tls" }));
		const tls = listed(bom).find(({ name }) => name === "tls");
		expect(tls?.licenses).toEqual([{ expression: "LicenseRef-tls" }]);
	});

	it("covers every text of its version, whatever the line endings", () => {
		const { notices } = run((value) => {
			reviewed(value);
			value.files["crates/tls/LICENSE"] = text.replace("\n", "\r\n");
			value.files["crates/tls/vendor/readline/COPYING"] = gpl;
		});
		expect(notices).toMatch(
			/^Component: pkg:cargo\/tls@1\.0\.0\n.*\n.*\nTexts: .*readline\/COPYING/m,
		);
	});

	it("does not cover another version or another text", () => {
		expect(refusal((value) => reviewed(value, { ref: "pkg:cargo/tls@1.0.1" }))).toBe(
			"pkg:cargo/tls@1.0.0: declares MPL-2.0, which needs a review or isn't what its text says",
		);
		const changed =
			"pkg:cargo/tls@1.0.0: its license text is not the one reviewed in overrides.json";
		expect(refusal((value) => reviewed(value, { sha256: hash(Buffer.from("other")) }))).toBe(
			changed,
		);
		expect(
			refusal((value) => {
				reviewed(value);
				value.files["crates/tls/LICENSE"] = `${text}And one more.\n`;
			}),
		).toBe(changed);
	});

	it("stops when a stored text, a field or an entry is not as reviewed", () => {
		const stored = (value: Release): void => {
			value.files["vendor/sqlite3mc.txt"] = mit("Someone else");
		};
		expect(() => run(stored)).toThrow(
			"pkg:generic/sqlite3mc@2.4.0: vendor/sqlite3mc.txt is not the reviewed text",
		);
		expect(() => run((value) => reviewed(value, { reason: "" }))).toThrow(
			"pkg:cargo/tls@1.0.0: reason must be a string",
		);
		expect(() => run((value) => reviewed(value, { license: "MIT OR" }))).toThrow(
			'"MIT OR" is not an SPDX expression',
		);
		expect(() =>
			run((value) => {
				reviewed(value);
				reviewed(value);
			}),
		).toThrow("pkg:cargo/tls@1.0.0 has two overrides");
	});

	it("keeps each stored text of the repository whole and in use", () => {
		const stored = [...readOverrides(path.join(sources, "overrides.json")).values()].flatMap(
			({ text }) => (text ? [text.file] : []),
		);
		expect(stored.toSorted()).toEqual(readdirSync(path.join(sources, "vendor")).toSorted());
	});

	// Node's license file names the GPL, so a version without a review can't be listed.
	it("covers the Node version that ships", () => {
		const pins = path.resolve(import.meta.dirname, "../../fetch-node/versions.json");
		const { bundled } = JSON.parse(readFileSync(pins, "utf8"));
		const reviews = readOverrides(path.join(sources, "overrides.json"));
		expect([...reviews.keys()]).toContain(`pkg:generic/node@${bundled}`);
	});
});

const component = (license: string, ...texts: readonly string[]) => ({
	ref: "pkg:npm/a@1.0.0",
	name: "a",
	version: "1.0.0",
	license,
	source: "https://example.test/a",
	texts: texts.map((text, index) => ({ file: `LICENSE-${index}`, sha256: "", text })),
});

describe("license texts", () => {
	const isc = `Permission to use this software for any purpose with or without fee is hereby
granted, provided that the above copyright notice and this permission notice
appear in all copies.`;

	it.each<[string, readonly string[], boolean]>([
		["MIT OR GPL-3.0-only", [mit("a")], true],
		["GPL-3.0-only OR MIT", [mit("a")], true],
		["MIT AND ISC", [mit("a"), isc], true],
		["MIT AND ISC", [mit("a")], false],
		["(MIT OR GPL-3.0-only) AND ISC", [isc], false],
		["ISC AND (GPL-3.0-only OR MIT)", [mit("a"), isc], true],
		["MIT OR GPL-3.0-only AND ISC", [mit("a")], true],
		["GPL-3.0-only", [gpl], false],
		["MPL-2.0", [mpl], false],
		["MIT WITH LLVM-exception", [mit("a")], false],
		["BSD-2-Clause", [bsd2], true],
		["BSD-3-Clause", [bsd2], false],
		["Apache-2.0", ["Apache License\nVersion 2.0, January 2004"], false],
		["blessing", [mit("a")], false],
	])("judges %s", (license, texts, backed) => {
		const judge = () => licensed(component(license, ...texts), new Map());
		if (backed) expect(judge().license).toBe(license);
		else expect(judge).toThrow("which needs a review or isn't what its text says");
	});

	it.each(["SEE LICENSE IN LICENSE", "MIT,ISC", "(MIT", "AND MIT", "MIT WITH", "MIT\nOR\nISC"])(
		"does not guess what %j means",
		(license) => {
			expect(() => licensed(component(license, mit("a")), new Map())).toThrow(
				"is not an SPDX expression",
			);
		},
	);

	it.each([
		["GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007", "general public license"],
		["under the terms of the GNU Lesser General\nPublic Licence", "general public licence"],
		["Mozilla Public License, version 2.0", "mozilla public license"],
		["Eclipse Public License - v 2.0", "eclipse public license"],
		["Licensed under the Academic Free License version 2.1", "academic free license"],
		[
			"COMMON DEVELOPMENT AND DISTRIBUTION LICENSE (CDDL) Version 1.0",
			"common development and distribution license",
		],
		['"Commons Clause" License Condition v1.0', "commons clause"],
		[
			"3. All advertising materials mentioning features or use of this software",
			"all advertising materials mentioning",
		],
		["The Software shall be used for Good, not Evil.", "shall be used for good not evil"],
		["Licensed under the GNU Public License, version 2", "gnu public license"],
		["the GNU Lesser Public License", "gnu lesser public license"],
		["// SPDX-License-Identifier: LGPL-2.1-or-later", "spdx license identifier lgpl"],
		["under the GNU General Pub-\n * lic License", "general public license"],
		["<b>GNU</b> General&nbsp;<i>Public</i> License", "general public license"],
	])("need a review if one says %j", (line, phrase) => {
		const judge = () => licensed(component("MIT", `${mit("a")}\n${line}\n`), new Map());
		expect(judge).toThrow(new Error(`LICENSE-0 says "${phrase}", which needs a review`));
	});

	it("are all named, because one review covers them", () => {
		const judge = (license: string) => () =>
			licensed(component(license, mit("a"), gpl, mpl), new Map());
		const named =
			'LICENSE-1 says "general public license", which needs a review; ' +
			'LICENSE-2 says "mozilla public license" and "general public license", which needs a review';
		expect(judge("MIT OR GPL-3.0-only")).toThrow(new Error(named));
		expect(judge("SEE LICENSE")).toThrow(
			new Error(`"SEE LICENSE" is not an SPDX expression; ${named}`),
		);
	});

	it.each([
		["LICENSE", true],
		["license-mit.md", true],
		["LICENCE.txt", true],
		["UNLICENSE", true],
		["COPYING", true],
		["NOTICE", false],
		["COPYRIGHT-OTHERS.txt", false],
		["ThirdPartyNotices.txt", false],
		["LICENSE-3rdparty.txt", false],
		["index.js.LICENSE.txt", false],
		["vendor/LICENSE", false],
	])("back the declared license from %s: %s", (file, backed) => {
		const texts = [licenseText(file, Buffer.from(mit("a")))];
		const judge = () => licensed({ ...component("MIT"), texts }, new Map());
		if (backed) expect(judge().texts).toEqual(texts);
		else expect(judge).toThrow("declares MIT but has no license file at its root");
	});

	it("come from every license and notice file, copied code's included", () => {
		const folder = path.join(base, "texts");
		const kept = [
			"3rdpartylicenses.txt",
			"COPYING",
			"CopyrightNotice.txt",
			"GPL-LICENSE.txt",
			"LICENSE-MIT",
			"LICENSES/MIT.txt",
			"NOTICE",
			"ThirdPartyNotices.txt",
			"UNLICENSE",
			"dist/index.js.LICENSE.txt",
			"dist/node_modules/other/LICENSE",
			"docs/oss-attribution.txt",
			"lib/bundle.js.LICENSE",
			"lib/gplv3.txt",
			"licence.md",
			"node_modules/other/LICENSE",
			"src/vendor/qs/LICENSE.md",
			"vendor/licenses/jquery/about.txt",
			"vendor/readline/LICENSE.html",
		];
		const left = [
			"LICENSE-empty",
			"README.md",
			"license.js",
			"licensed.txt",
			"licenses/index.js",
			"node_modules/.bin/license-checker",
			"notices.rs",
			"src/gplot.txt",
		];
		for (const file of [...kept, ...left])
			put(folder, file, file === "LICENSE-empty" ? "\n" : file);
		expect(licenseTexts(folder).map(({ file }) => file)).toEqual(kept);
	});

	it("are printed whole, once each, and never read as a component", () => {
		const { notices } = run((value) => {
			value.files["crates/tls/LICENSE-MIT"] = `\r\n${mit("tls")}Component: pkg:npm/a@1.0.0\r\n`;
			value.files["crates/derive/LICENSE-MIT"] = mit("tls");
			value.files["crates/linked/LICENSE-MIT"] = mit("tls").replaceAll("\n", "\r\n");
		});
		expect(notices).toContain("\n  Component: pkg:npm/a@1.0.0\n");
		expect(notices).not.toContain("\nComponent: pkg:npm/a@1.0.0\n");
		expect(notices).not.toContain("\r");
		// derive and linked share one text, tls has its own.
		expect(notices.match(/^ {2}Copyright \(c\) 2026 tls$/gm)).toHaveLength(2);
		expect(notices).toMatch(/^Component: pkg:cargo\/derive@1\.0\.0\n.*\n.*\nTexts: 2 /m);
		expect(notices).toMatch(/^Component: pkg:cargo\/linked@1\.0\.0\n.*\n.*\nTexts: 2 /m);
	});

	it("must be UTF-8", () => {
		const folder = path.join(base, "latin1");
		put(folder, "LICENSE", Buffer.from("Copyright \xa9 2026", "latin1"));
		expect(() => licenseTexts(folder)).toThrow("LICENSE is not UTF-8 text");
	});

	it("can't add a component through a file's name", () => {
		const file = "x\nComponent: pkg:npm/a@1.0.0";
		expect(() => licenseText(file, Buffer.from("text"))).toThrow(
			`${JSON.stringify(file)} has a control character`,
		);
	});
});

describe("the two files", () => {
	it("are the same bytes from another folder and another order", () => {
		const first = run();
		const again = run(
			(value) => {
				value.shipped.npm = ["packages/shared", "apps/hub"];
				value.lock.importers = Object.fromEntries(
					Object.entries(value.lock.importers).toReversed(),
				);
				value.crates = Object.fromEntries(Object.entries(value.crates).toReversed());
			},
			path.join(base, "elsewhere"),
		);
		expect(again).toEqual(first);
		const document = JSON.parse(first.bom);
		expect(document).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.6", version: 1 });
		expect(document).not.toHaveProperty("serialNumber");
		expect(document.metadata).not.toHaveProperty("timestamp");
	});

	it("hold each component once, and at least one", () => {
		const target = { version: "0.1.0", target: "win-x64" };
		const one = component("MIT", mit("a"));
		expect(() => render(target, [one, one])).toThrow("pkg:npm/a@1.0.0 is listed twice");
		expect(() => render(target, [])).toThrow("no components");
	});

	it("pass the guard's own notice check", () => {
		const options = write(release());
		const { bom, notices, count } = generate(options);
		const stage = path.join(base, "checked");
		const inspect = (notices: string) => {
			put(stage, "bom.cdx.json", bom);
			put(stage, "THIRD_PARTY_NOTICES", notices);
			return guard(
				{
					schemaVersion: 1,
					version: "0.1.0",
					artifacts: inventory(stage),
					npm: [],
					notices: { path: "THIRD_PARTY_NOTICES", sbom: "bom.cdx.json" },
				},
				{ root: stage, repo: options.repo, scope: "artifacts" },
			);
		};
		expect(inspect(notices).checks).toContain("sbom-notices");
		expect(listed(bom)).toHaveLength(count);
		expect(inspect(notices.replace("Component: pkg:npm/tiny@1.0.0\n", "")).findings).toContainEqual(
			{
				check: "sbom-notices",
				reason: "notice missing or duplicated: pkg:npm/tiny@1.0.0",
			},
		);
	});
});

describe("notices:generate", () => {
	const quietly = (argv: readonly string[]) => {
		const lines: string[] = [];
		for (const name of ["log", "error"] as const)
			vi.spyOn(console, name).mockImplementation((line) => lines.push(String(line)));
		return { code: main(argv), output: lines.join("\n") };
	};
	const absent = (value: Release): void => {
		value.shipped.npm = ["apps/hub", "apps/web"];
		value.files["repo/apps/app/src-tauri/Cargo.toml"] = undefined;
	};
	function args(change: (value: Release) => void) {
		const value = release();
		change(value);
		const options = write(value);
		const out = path.join(base, `out-${counter++}`);
		const flags = { stage: options.stage, out, input: options.input, repo: options.repo };
		return { out, argv: Object.entries(flags).flatMap(([name, file]) => [`--${name}`, file]) };
	}

	it("explains itself", () => {
		expect(quietly(["--help"])).toMatchObject({ code: 0 });
		for (const argv of [[], ["--stage", "."], ["--out", "."]]) {
			const { code, output } = quietly(argv);
			expect(code).toBe(2);
			expect(output).toContain("usage: ");
		}
		expect(quietly(["--stage", ".", "--out", ".", "--offline"])).toMatchObject({ code: 2 });
	});

	it("writes both files, once", () => {
		const { out, argv } = args(() => {});
		expect(quietly(argv)).toEqual({ code: 0, output: "notices: listed 14 components" });
		expect(readdirSync(out).toSorted()).toEqual(["THIRD_PARTY_NOTICES", "bom.cdx.json"]);
		expect(listed(readFileSync(path.join(out, "bom.cdx.json"), "utf8"))).toHaveLength(14);
		expect(quietly(argv)).toMatchObject({ code: 2 });
	});

	it("names everything it can't list and writes nothing", () => {
		const { out, argv } = args(absent);
		const { code, output } = quietly(["--", ...argv]);
		expect(code).toBe(1);
		expect(output.split("\n")).toEqual([
			"apps/web: ships, but is not a workspace package here",
			"apps/app/src-tauri/Cargo.toml: ships, but is not in the repository",
		]);
		expect(existsSync(out)).toBe(false);
	});

	it.each<[string, (value: Release) => void]>([
		[
			"pnpm-lock.yaml: only lockfileVersion 9.0 is supported",
			(value) => {
				value.lockfileVersion = "8.0";
			},
		],
		[
			"invalid YAML: pnpm-lock.yaml",
			(value) => {
				value.files["repo/pnpm-lock.yaml"] = "canary: 7f3a91: a";
			},
		],
		[
			"invalid JSON: input.json",
			(value) => {
				value.files["input.json"] = "canary-7f3a91";
			},
		],
		[
			"missing file: LICENSE.node",
			(value) => {
				value.files["stage/LICENSE.node"] = undefined;
			},
		],
	])("tells a broken input from a refused component, and prints only %j", (output, change) => {
		expect(quietly(args(change).argv)).toEqual({ code: 2, output });
	});

	it.each(["THIRD_PARTY_NOTICES", "bom.cdx.json"])("does not replace %s", (name) => {
		const { out, argv } = args(absent);
		put(out, name, "earlier");
		const { code, output } = quietly(argv);
		expect(code).toBe(2);
		expect(output).toContain(`${name} already exists`);
		expect(readdirSync(out)).toEqual([name]);
		expect(readFileSync(path.join(out, name), "utf8")).toBe("earlier");
	});
});

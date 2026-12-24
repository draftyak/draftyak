import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { canonicalize } from "@draftyak/protocol/jcs";
import { describe, expect, it } from "vitest";
import { verifyNativeAppRelease } from "../../../apps/hub/src/installer/native-app-release.ts";
import { verifyNativeReleaseV2 } from "../../../apps/hub/src/plugins/installer/native-release-v2.ts";
import { pilotPlugins } from "../src/checks/pilot-surfaces.ts";
import { signedRelease } from "../src/signed-release.ts";

const ids = Object.keys(pilotPlugins);
const digest = "0".repeat(64);
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
const file = (name: string, bytes = 1) => ({ path: name, sha256: digest, bytes });
const pin = (id: string, version = "0.0.0") => ({
	name: `@draftyak/${id}`,
	version,
	integrity,
	entry: "dist/index.mjs",
});

const first = {
	v: 1,
	application: "draftyak",
	version: "0.1.0",
	platform: "linux",
	arch: "x64",
	executable: "node",
	entry: "hub/hub.mjs",
	bundles: ids.map((id) => ({ id, archive: `plugins/${id}.tgz`, package: pin(id) })),
	files: ["hub/hub.mjs", "node", ...ids.map((id) => `plugins/${id}.tgz`)].map((name) => file(name)),
};
const candidate = {
	id: "channel-gmail",
	archive: "candidates/channel-gmail.tgz",
	package: pin("channel-gmail", "0.0.1"),
	expectedSurfaceDigest: digest,
};
const second = {
	...first,
	v: 2,
	bundles: first.bundles.map((bundle) => ({ ...bundle, expectedSurfaceDigest: digest })),
	candidates: [candidate],
	files: [...first.files, file(candidate.archive)],
};
type Release = Record<string, unknown> & Pick<typeof first, "bundles" | "files">;

const keys = generateKeyPairSync("ed25519");
const readers = [verifyNativeAppRelease, verifyNativeReleaseV2];

/** What the hub admits from a correctly signed manifest, or undefined. */
function hub(bytes: Buffer) {
	for (const [index, verify] of readers.entries()) {
		const domain = `DraftYak native application release v${index + 1}\0`;
		const signature = sign(null, Buffer.concat([Buffer.from(domain), bytes]), keys.privateKey);
		try {
			return verify(bytes, signature, keys.publicKey);
		} catch {}
	}
	return undefined;
}

function guard(bytes: Buffer) {
	try {
		return signedRelease(bytes, ids);
	} catch {
		return undefined;
	}
}

const written = (release: unknown): Buffer => Buffer.from(canonicalize(release));
const without = (release: object, name: string) =>
	Object.fromEntries(Object.entries(release).filter(([key]) => key !== name));
/** The release with a changed first bundle. */
const bundle = (release: Release, change: object) => ({
	...release,
	bundles: release.bundles.map((row, index) => (index === 0 ? { ...row, ...change } : row)),
});
const locked = (release: Release, change: object) =>
	bundle(release, { package: { ...pin(ids[0] ?? ""), ...change } });
const listed = (release: Release, ...added: unknown[]) => ({
	...release,
	files: [...release.files, ...added],
});

describe.each([
	["first", first as Release],
	["second", second as Release],
])("the hub's %s signed format", (_name, release) => {
	it.each<[string, unknown]>([
		["as the release writes it", release],
		["with files in another order", { ...release, files: release.files.toReversed() }],
		["with an empty file", listed(release, file("hub/empty", 0))],
		["for a release candidate", { ...release, version: "0.1.0-rc.1" }],
		["with build metadata in its version", { ...release, version: "0.1.0+build.01" }],
		["for macOS", { ...release, platform: "darwin", arch: "arm64" }],
		["for Windows", { ...release, platform: "win32" }],
	])("is read %s", (_case, value) => {
		const bytes = written(value);
		const { version, platform, arch, executable, entry, bundles, files, ...rest } =
			hub(bytes) ?? {};
		const candidates = "candidates" in rest ? rest.candidates : [];
		expect(version).toBeDefined();
		expect(guard(bytes)).toMatchObject({ version, platform, arch, executable, entry, files });
		expect(guard(bytes)?.bundles.map((row) => [row.id, row.archive, row.package.version])).toEqual(
			[...(bundles ?? []), ...candidates].map((row) => [row.id, row.archive, row.package.version]),
		);
	});

	const [node = file("node")] = release.files.filter((row) => row.path === "node");
	const many = (count: number, length: number) =>
		Array.from({ length: count }, (_, index) => file(`x/${index}`.padEnd(length, "x")));
	it.each<[string, unknown]>([
		["an unknown field", { ...release, added: true }],
		["no entry", without(release, "entry")],
		["no files field", without(release, "files")],
		["another format number", { ...release, v: 3 }],
		["a format number that is text", { ...release, v: String(release.v) }],
		["another application", { ...release, application: "other" }],
		["a version with a leading zero", { ...release, version: "0.01.0" }],
		["a short version", { ...release, version: "0.1" }],
		["a numeric prerelease with a leading zero", { ...release, version: "0.1.0-rc.01" }],
		["a version of 129 characters", { ...release, version: `0.1.0-${"x".repeat(123)}` }],
		["the stager's name for Windows", { ...release, platform: "win" }],
		["another architecture", { ...release, arch: "ia32" }],
		["an executable it does not list", { ...release, executable: "other" }],
		["an entry it does not list", { ...release, entry: "hub/other.mjs" }],
		["one file as executable and entry", { ...release, entry: "node" }],
		["no files", { ...release, files: [] }],
		["files that are not a list", { ...release, files: {} }],
		["4,097 files", listed(release, ...many(4097 - release.files.length, 0))],
		["more than 1 MiB of text", listed(release, ...many(4000, 200))],
		["a file record with another field", listed(release, { ...file("hub/x"), mode: 1 })],
		["a file record without a size", listed(release, without(file("hub/x"), "bytes"))],
		["a negative size", listed(release, file("hub/x", -1))],
		["a file over 256 MiB", listed(release, file("hub/x", 256 * 1024 * 1024 + 1))],
		[
			"more than 512 MiB in all",
			listed(release, file("hub/x", 256 * 1024 * 1024), file("hub/y", 256 * 1024 * 1024)),
		],
		["an uppercase digest", listed(release, { ...file("hub/x"), sha256: "A".repeat(64) })],
		["a short digest", listed(release, { ...file("hub/x"), sha256: "0".repeat(63) })],
		["one file twice", listed(release, node)],
		["two paths that differ in case", listed(release, file("HUB/hub.mjs"))],
		["a file that is also a folder", listed(release, file("node/x"))],
		["an absolute path", listed(release, file("/hub/x"))],
		["a parent folder in a path", listed(release, file("hub/../x"))],
		["a backslash in a path", listed(release, file("hub\\x"))],
		["a path of 201 characters", listed(release, file("x".repeat(201)))],
		["itself as a file", listed(release, file("release.manifest.json"))],
		["its signature as a file", listed(release, file("RELEASE.SIGNATURE"))],
		["four bundles", { ...release, bundles: release.bundles.slice(1) }],
		["six bundles", { ...release, bundles: [...release.bundles, release.bundles[0]] }],
		["one plugin twice", bundle(release, { id: ids[1], package: pin(ids[1] ?? "") })],
		["another plugin", bundle(release, { id: "tool-hello", package: pin("tool-hello") })],
		["a plugin archive it does not list", bundle(release, { archive: "plugins/other.tgz" })],
		["one archive for two plugins", bundle(release, { archive: `plugins/${ids[1]}.tgz` })],
		["its executable as an archive", bundle(release, { archive: "node" })],
		["a bundle with another field", bundle(release, { added: true })],
		["a pin for another package", locked(release, { name: "@draftyak/tool-hello" })],
		["a pin with another field", locked(release, { added: true })],
		["a pin with a short version", locked(release, { version: "1" })],
		["a pin with another hash", locked(release, { integrity: `sha256-${"A".repeat(86)}==` })],
		[
			"a pin with another spelling of its hash",
			locked(release, { integrity: integrity.replace("A==", "B==") }),
		],
		["a pinned entry outside the package", locked(release, { entry: "../index.mjs" })],
		["a pinned entry with a space", locked(release, { entry: "dist/in dex.mjs" })],
	])("is refused with %s", (_case, value) => {
		const bytes = written(value);
		expect(hub(bytes)).toBeUndefined();
		expect(guard(bytes)).toBeUndefined();
	});

	it.each<[string, (text: string) => string | Buffer]>([
		["another layout", (text) => JSON.stringify(JSON.parse(text), null, 2)],
		["a final newline", (text) => `${text}\n`],
		["a repeated name", (text) => text.replace("{", '{"arch":"x64",')],
		["invalid UTF-8", (text) => Buffer.concat([Buffer.from(text), Buffer.from([0xff])])],
		["nothing in it", () => ""],
		["a list", (text) => `[${text}]`],
	])("is refused with %s", (_case, change) => {
		const bytes = Buffer.from(change(canonicalize(release)));
		expect(hub(bytes)).toBeUndefined();
		expect(guard(bytes)).toBeUndefined();
	});
});

describe("candidates", () => {
	it("may be absent in the second format", () => {
		const bytes = written({ ...second, candidates: [] });
		expect(hub(bytes)).toBeDefined();
		expect(guard(bytes)?.bundles).toHaveLength(ids.length);
	});

	it.each<[string, unknown]>([
		["in the first format", { ...first, candidates: [] }],
		["missing from the second format", without(second, "candidates")],
		["without an expected surface", bundle(second, { expectedSurfaceDigest: undefined })],
		["with a surface that is no digest", bundle(second, { expectedSurfaceDigest: "x" })],
		["with a surface in the first format", bundle(first, { expectedSurfaceDigest: digest })],
		[
			"with the version already selected",
			{ ...second, candidates: [{ ...candidate, package: pin("channel-gmail") }] },
		],
		[
			"with a selected plugin's archive",
			{ ...second, candidates: [{ ...candidate, archive: "plugins/channel-gmail.tgz" }] },
		],
		[
			"twice for one plugin",
			{
				...listed(second, file("candidates/other.tgz")),
				candidates: [candidate, { ...candidate, archive: "candidates/other.tgz" }],
			},
		],
		["for another plugin", { ...second, candidates: [{ ...candidate, id: "tool-hello" }] }],
	])("are refused %s", (_case, value) => {
		const bytes = Buffer.from(canonicalize(JSON.parse(JSON.stringify(value))));
		expect(hub(bytes)).toBeUndefined();
		expect(guard(bytes)).toBeUndefined();
	});
});

it("loads nothing from the tools that make a release", () => {
	const tools = path.resolve(import.meta.dirname, "../..");
	const loaded = new Set<string>();
	const packages = new Set<string>();
	const follow = (source: string): void => {
		if (loaded.has(source)) return;
		loaded.add(source);
		for (const [, target = ""] of readFileSync(source, "utf8").matchAll(
			/\b(?:from|import)\s*\(?\s*"([^"]+)"/g,
		)) {
			if (target.startsWith(".")) follow(path.resolve(path.dirname(source), target));
			else if (!isBuiltin(target)) packages.add(target.split("/").slice(0, 2).join("/"));
		}
	};
	follow(path.join(tools, "release-guard/src/cli.ts"));
	const used = [...loaded].map((source) => path.relative(tools, source).split(path.sep)[0]);
	expect([...new Set(used)].sort()).toEqual(["fetch-node", "release-guard"]);
	expect([...packages].sort()).toEqual(["@draftyak/bounded-files", "@draftyak/protocol"]);
});

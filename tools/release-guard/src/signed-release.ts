import {
	assertPortableFileTree,
	checkedFileRecord,
	portableRelativePath,
} from "@draftyak/bounded-files";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { type FileRecord, fields, object, records, strictJson } from "./integrity.ts";

// The hub's admission code decides what a signed release looks like. This reader repeats its
// rules and shares no code with the tools that write these files, so a mistake there shows here.
export const RELEASE_MANIFEST = "release.manifest.json";
export const RELEASE_SIGNATURE = "release.signature";
export const RELEASE_INVENTORY = "inventory.json";

export interface SignedBundle {
	readonly id: string;
	readonly archive: string;
	readonly package: {
		readonly version: string;
		readonly integrity: string;
		readonly entry: string;
	};
}

export interface SignedRelease {
	readonly version: string;
	readonly platform: string;
	readonly arch: string;
	readonly executable: string;
	readonly entry: string;
	/** One bundle for each plugin, then the candidates that format 2 may add. */
	readonly bundles: readonly SignedBundle[];
	readonly files: readonly FileRecord[];
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILES = 4096;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;

const common = ["v", "application", "version", "platform", "arch", "executable", "entry"];
const versionPattern =
	/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*))?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/;

function refuse(): never {
	throw new Error("signed release refused");
}

function row(value: unknown, names: readonly string[]): Record<string, unknown> {
	const item = object(value);
	fields(item, names);
	if (names.some((name) => !Object.hasOwn(item, name))) refuse();
	return item;
}

function list(value: unknown, minimum: number, maximum: number): readonly unknown[] {
	if (!Array.isArray(value) || value.length < minimum || value.length > maximum) refuse();
	return value;
}

function version(value: unknown): string {
	if (typeof value !== "string" || value.length > 128 || !versionPattern.test(value)) refuse();
	return value;
}

function portable(value: unknown): string {
	return portableRelativePath(value, {
		maximumLength: 200,
		maximumComponents: 16,
		maximumComponentLength: 200,
	});
}

function releaseFile(value: unknown): string {
	const name = portable(value);
	if ([RELEASE_MANIFEST, RELEASE_SIGNATURE].includes(name.toLowerCase())) refuse();
	return name;
}

function integrity(value: unknown): string {
	if (typeof value !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) refuse();
	const digest = value.slice("sha512-".length);
	if (Buffer.from(digest, "base64").toString("base64") !== digest) refuse();
	return value;
}

function pin(value: unknown, id: string): SignedBundle["package"] {
	const item = row(value, ["name", "version", "integrity", "entry"]);
	if (item.name !== `@draftyak/${id}`) refuse();
	const entry = portable(item.entry);
	if (entry.split("/").some((part) => !/^[\w@+-][\w@.+-]*$/.test(part))) refuse();
	return { version: version(item.version), integrity: integrity(item.integrity), entry };
}

/**
 * Read a release manifest that the hub would admit for these plugins, in either signed format.
 * It throws for any other, without quoting it. The signature is not checked here.
 */
export function signedRelease(bytes: Buffer, plugins: readonly string[]): SignedRelease {
	if (bytes.length > MAX_MANIFEST_BYTES) refuse();
	const parsed = object(parseStrict(bytes));
	if (!Buffer.from(canonicalize(parsed)).equals(bytes)) refuse();
	const second = parsed.v === 2;
	if (!second && parsed.v !== 1) refuse();
	const data = row(parsed, [...common, "bundles", "files", ...(second ? ["candidates"] : [])]);
	if (
		data.application !== "draftyak" ||
		(data.platform !== "win32" && data.platform !== "darwin" && data.platform !== "linux") ||
		(data.arch !== "x64" && data.arch !== "arm64")
	)
		refuse();

	let total = 0;
	const files = list(data.files, 1, MAX_FILES).map((value): FileRecord => {
		const file = checkedFileRecord(value, {
			byteField: "bytes",
			minimum: 0,
			maximum: MAX_FILE_BYTES,
		});
		total += file.byteLength;
		return { path: releaseFile(file.path), sha256: file.sha256, bytes: file.byteLength };
	});
	if (total > MAX_TOTAL_BYTES) refuse();
	const names = new Set(files.map((file) => file.path));
	assertPortableFileTree([RELEASE_MANIFEST, RELEASE_SIGNATURE, ...files.map((file) => file.path)]);
	const executable = releaseFile(data.executable);
	const entry = releaseFile(data.entry);
	// Every path the release gives a role is listed, and no path has two roles.
	const taken = new Set([executable, entry]);
	if (taken.size !== 2 || ![...taken].every((name) => names.has(name))) refuse();

	const bundle = (value: unknown): SignedBundle => {
		const item = row(value, [
			"id",
			"package",
			"archive",
			...(second ? ["expectedSurfaceDigest"] : []),
		]);
		const id = plugins.find((plugin) => plugin === item.id);
		const archive = releaseFile(item.archive);
		if (id === undefined || !names.has(archive) || taken.has(archive)) refuse();
		if (
			second &&
			(typeof item.expectedSurfaceDigest !== "string" ||
				!/^[0-9a-f]{64}$/.test(item.expectedSurfaceDigest))
		)
			refuse();
		taken.add(archive);
		return { id, archive, package: pin(item.package, id) };
	};
	const selected = list(data.bundles, plugins.length, plugins.length).map(bundle);
	const versions = new Map(selected.map((item) => [item.id, item.package.version]));
	const candidates = second ? list(data.candidates, 0, plugins.length).map(bundle) : [];
	if (
		versions.size !== plugins.length ||
		new Set(candidates.map((item) => item.id)).size !== candidates.length ||
		candidates.some((item) => versions.get(item.id) === item.package.version)
	)
		refuse();
	return {
		version: version(data.version),
		platform: data.platform,
		arch: data.arch,
		executable,
		entry,
		bundles: [...selected, ...candidates],
		files,
	};
}

/** The records of inventory.json, which describes every signed file except itself. */
export function signedInventory(bytes: Buffer): readonly FileRecord[] {
	const item = row(strictJson(bytes, RELEASE_INVENTORY), ["schemaVersion", "files"]);
	if (item.schemaVersion !== 1) refuse();
	return records(item.files);
}

import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { readBoundedRegularFile } from "@draftyak/bounded-files";
import { parseStrict } from "@draftyak/protocol/jcs";
import { preparePinnedPackage } from "../../../apps/hub/src/artifacts/index.ts";
import { declaration } from "../../../apps/hub/src/plugins/installer/policy.ts";
import { NativeAppReleaseBuilder } from "./builder.ts";
import { buildNativeAppReleaseFromBundle } from "./bundle.ts";
import {
	MAX_FILE_BYTES,
	MAX_MANIFEST_BYTES,
	type NativeAppReleaseManifest,
	nativeAppReleaseBytes,
	nativeAppReleaseSigningBytes,
	parseNativeAppRelease,
	parseNativeAppReleaseSigningBytes,
} from "./manifest.ts";
import {
	INVENTORY_FILE,
	MANIFEST_FILE,
	type NativeAppReleaseCode,
	NativeAppReleaseError,
	SIGNATURE_FILE,
} from "./paths.ts";

export const SIGNING_FILE = "release.to-sign";
const BUNDLE_FILE = "bundle.json";

/** A refusal in words for the person who runs the build. It names no path outside the release. */
export class HandoverError extends Error {
	override name = "HandoverError";
}

const refusals: Readonly<Record<NativeAppReleaseCode, string>> = {
	manifest: "bundle.json or the list of plugins does not describe this stage",
	path: "the stage has a link, an empty folder or a file name that cannot be released",
	file: "a file changed while it was read, or a plugin archive does not have its listed integrity",
	bounds:
		"the stage has more files or bytes than the installed app reads, or not five plugins are listed",
	state: "the stage could not be read to the end",
	cleanup: `the work stopped halfway: delete ${MANIFEST_FILE} and ${SIGNATURE_FILE} from the stage`,
};

function fail(message: string): never {
	throw new HandoverError(message);
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function read(stage: string, file: string, maximum: number): Buffer {
	try {
		return readBoundedRegularFile(path.join(stage, file), { maximum, minimum: 1 });
	} catch {
		return fail(`the stage has no readable ${file}`);
	}
}

/** What bundle.json says, which the builder compares with the bytes that it measures. */
function bundleOf(stage: string): unknown {
	const source = read(stage, BUNDLE_FILE, MAX_MANIFEST_BYTES);
	let bundle: unknown;
	try {
		bundle = parseStrict(source);
	} catch {
		return fail(`${BUNDLE_FILE} is not valid JSON`);
	}
	if (bundle !== null && typeof bundle === "object" && Object.hasOwn(bundle, "profile"))
		fail("a stage with a profile is for development and is never released");
	return bundle;
}

async function withBuilder(
	stage: string,
	use: (builder: NativeAppReleaseBuilder) => Promise<NativeAppReleaseManifest>,
): Promise<NativeAppReleaseManifest> {
	try {
		const builder = new NativeAppReleaseBuilder(stage);
		try {
			return await use(builder);
		} finally {
			await builder.close();
		}
	} catch (error) {
		if (error instanceof NativeAppReleaseError) return fail(refusals[error.code]);
		throw error;
	}
}

const measured = (stage: string, bundles: unknown): Promise<NativeAppReleaseManifest> =>
	withBuilder(stage, (builder) =>
		buildNativeAppReleaseFromBundle(builder, bundleOf(stage), bundles),
	);

/** A power cut, for example, leaves one of the two release files, or a signature that is not whole. */
export function assertNotHalfSigned(stage: string): void {
	const size = (file: string): number | undefined =>
		statSync(path.join(stage, file), { throwIfNoEntry: false })?.size;
	const found = [MANIFEST_FILE, SIGNATURE_FILE].filter((file) => size(file) !== undefined);
	if (found.length === 1 || (found.length === 2 && size(SIGNATURE_FILE) !== 64))
		fail(
			`a signing of this stage stopped halfway: delete ${found.join(" and ")} from it, then run attach again`,
		);
}

function assertUnsigned(stage: string): void {
	assertNotHalfSigned(stage);
	if (existsSync(path.join(stage, MANIFEST_FILE))) fail("the stage is signed already");
}

/**
 * The release manifest lists every file but itself and its signature. inventory.json is one of
 * them, so it was written before and describes the others only. bundle-hub writes it as JSON with
 * two-space indentation and one final newline.
 */
function assertInventoried({ files }: NativeAppReleaseManifest): void {
	const others = files
		.filter((file) => file.path !== INVENTORY_FILE)
		.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes }));
	const expected = Buffer.from(`${JSON.stringify({ schemaVersion: 1, files: others }, null, 2)}\n`);
	const found = files.find((file) => file.path === INVENTORY_FILE);
	if (found?.sha256 !== sha256(expected))
		fail(`${INVENTORY_FILE} does not describe exactly the other files of the stage`);
}

/** Gives a check of the hub, which refuses without a reason, the words for a person. */
function checked<Result>(check: () => Result, refusal: string): Result {
	try {
		return check();
	} catch {
		return fail(refusal);
	}
}

/** Checks the plugins as the hub will. Its refusal would come only after the owner has signed. */
function assertPlugins(stage: string, { bundles }: NativeAppReleaseManifest): void {
	for (const { id, archive, package: listed } of bundles) {
		const bytes = read(stage, archive, MAX_FILE_BYTES);
		const plugin = checked(
			() => preparePinnedPackage(bytes, listed),
			`${archive} is not the package that the list of plugins describes: ${listed.name} ${listed.version} with the entry ${listed.entry}`,
		);
		checked(
			() => declaration(plugin, id),
			`the hub would refuse ${archive}: its package.json, draftyak.plugin.json or another file breaks a rule for bundled plugins`,
		);
	}
}

/** Says which file no longer is what the signed release lists. */
function assertSame(signed: NativeAppReleaseManifest, found: NativeAppReleaseManifest): void {
	if (Buffer.from(nativeAppReleaseBytes(signed)).equals(nativeAppReleaseBytes(found))) return;
	const now = new Map(found.files.map((file) => [file.path, file]));
	for (const file of signed.files) {
		const other = now.get(file.path);
		if (!other) fail(`the stage is not the signed one: ${file.path} is missing`);
		if (other.sha256 !== file.sha256) fail(`the stage is not the signed one: ${file.path} differs`);
		now.delete(file.path);
	}
	const [extra] = now.keys();
	fail(`the stage is not the signed one: ${extra ?? BUNDLE_FILE} is not what was signed`);
}

function assertSigned(bytes: Uint8Array, signature: Uint8Array, publicKey: KeyObject): void {
	if (signature.length !== 64)
		fail("the signature must be the 64 bytes that Ed25519 makes, not text or another format");
	if (!verify(null, bytes, publicKey, signature))
		fail("the signature does not fit: another key made it, or it is for other bytes");
}

/** Reads the public half of the release key from a PEM file's text. */
export function releasePublicKey(pem: string): KeyObject {
	if (pem.includes("PRIVATE KEY"))
		fail("this is a private key: only its public half may be on a machine that builds");
	let key: KeyObject | undefined;
	try {
		if (pem.startsWith("-----BEGIN PUBLIC KEY-----")) key = createPublicKey(pem);
	} catch {
		// Refused below, like every other file that holds no such key.
	}
	if (key?.asymmetricKeyType !== "ed25519") fail("the public key must be an Ed25519 key as PEM");
	return key;
}

export interface SigningRequest {
	readonly manifest: NativeAppReleaseManifest;
	/** The exact bytes that the owner signs. */
	readonly bytes: Uint8Array;
	/** What the owner compares before signing. */
	readonly comparison: string;
}

function comparison(manifest: NativeAppReleaseManifest, bytes: Uint8Array): string {
	const digests = new Map(manifest.files.map((file) => [file.path, file.sha256]));
	const row = (file: string, note = ""): string => `${digests.get(file)}  ${file}${note}`;
	const total = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
	return [
		`DraftYak ${manifest.version} for ${manifest.platform} ${manifest.arch}`,
		`${manifest.files.length} files, ${total} bytes`,
		"",
		"SHA-256 of the bytes to sign:",
		`${sha256(bytes)}  ${SIGNING_FILE}`,
		"",
		"SHA-256 of files in this release:",
		...[INVENTORY_FILE, manifest.executable, manifest.entry].map((file) => row(file)),
		...manifest.bundles.map((plugin) =>
			row(plugin.archive, `  (${plugin.id} ${plugin.package.version})`),
		),
		"",
	].join("\n");
}

/** Measures a finished stage for the owner's signature. It writes nothing. */
export async function requestReleaseSignature(
	stage: string,
	bundles: unknown,
): Promise<SigningRequest> {
	assertUnsigned(stage);
	const manifest = await measured(stage, bundles);
	assertInventoried(manifest);
	assertPlugins(stage, manifest);
	const bytes = nativeAppReleaseSigningBytes(manifest);
	return { manifest, bytes, comparison: comparison(manifest, bytes) };
}

/** Adds the release manifest and its signature to the stage that the request was made from. */
export async function attachReleaseSignature(
	stage: string,
	request: Buffer,
	signature: Uint8Array,
	publicKey: KeyObject,
): Promise<NativeAppReleaseManifest> {
	assertUnsigned(stage);
	assertSigned(request, signature, publicKey);
	let signed: NativeAppReleaseManifest;
	try {
		signed = parseNativeAppReleaseSigningBytes(request);
	} catch {
		return fail(`${SIGNING_FILE} is not a signing request`);
	}
	assertInventoried(signed);
	assertSame(signed, await measured(stage, signed.bundles));
	return withBuilder(stage, (builder) =>
		builder.attachFromBundle(bundleOf(stage), signed.bundles, signature, publicKey),
	);
}

/** Reads a signed stage in full. Anything but the release that this key signed is refused. */
export async function checkSignedRelease(
	stage: string,
	publicKey: KeyObject,
): Promise<NativeAppReleaseManifest> {
	let signed: NativeAppReleaseManifest;
	try {
		signed = parseNativeAppRelease(read(stage, MANIFEST_FILE, MAX_MANIFEST_BYTES));
	} catch (error) {
		if (error instanceof HandoverError) throw error;
		return fail(`${MANIFEST_FILE} is not a release manifest`);
	}
	const signature = read(stage, SIGNATURE_FILE, MAX_MANIFEST_BYTES);
	assertSigned(nativeAppReleaseSigningBytes(signed), signature, publicKey);
	assertInventoried(signed);
	assertSame(signed, await measured(stage, signed.bundles));
	return signed;
}

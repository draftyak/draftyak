import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { canonicalize } from "@draftyak/protocol/jcs";
import {
	bundle,
	NATIVE_NAME,
	NATIVE_REQUIRED,
	NATIVE_VERSION,
} from "../../../bundle-hub/src/bundle.ts";
import { HUB_MIGRATION_FILES } from "../../../bundle-hub/src/hub-migrations.ts";
import { inventoryOf } from "../../../bundle-hub/src/inventory.ts";
import { canonicalLauncher } from "../../../bundle-hub/src/launcher.ts";
import { tar, zip } from "../../../fetch-node/test/archives.ts";
import {
	finalizeNativeAppReleaseFromBundle,
	NativeAppReleaseBuilder,
	type NativeAppReleaseManifest,
} from "../../../native-app-release/src/index.ts";
import { type FileRecord, hash } from "../../src/integrity.ts";
import type { NodeSource } from "../../src/trusted-node.ts";

export const version = "0.1.0";
export const nodeVersion: string = canonicalLauncher().policy.bundled;
export const releaseManifest = "release.manifest.json";
export const releaseSignature = "release.signature";
export const stageInventory = "inventory.json";
export const noticeFiles = ["THIRD_PARTY_NOTICES", "bom.cdx.json"] as const;

export interface DesktopTarget extends Pick<NodeSource, "platform" | "arch"> {
	readonly installer: string;
}

export const desktopTargets = [
	{ platform: "win", arch: "x64", installer: "DraftYak_0.1.0_x64-setup.exe" },
	{ platform: "darwin", arch: "arm64", installer: "DraftYak_0.1.0_aarch64.dmg" },
	{ platform: "linux", arch: "x64", installer: "DraftYak_0.1.0_amd64.deb" },
] as const satisfies readonly DesktopTarget[];

const profiles = {
	"channel-gmail": "gmail-v1",
	"channel-slack": "slack-v1",
	"ai-messages-api": "messages-api-v1",
	"ai-responses-api": "responses-api-v1",
	"ai-chat-completions": "chat-completions-v1",
} as const;
export type PluginId = keyof typeof profiles;
export const pluginIds = Object.keys(profiles) as PluginId[];

export function pluginManifest(id: PluginId): Record<string, unknown> {
	const channel = id.startsWith("channel-");
	const gmail = id === "channel-gmail";
	return {
		id: `@draftyak/${id}`,
		version: "0.0.0",
		kind: channel ? "channel" : "ai-provider",
		contract: {
			extension: `io.github.draftyak/${channel ? "channel" : "ai-provider"}`,
			version: 1,
		},
		sdk: "1.0.0",
		runtime: "node",
		isolation: "standard",
		auth: { kind: channel ? "token-paste" : "api-key", scopes: [], requiredGrantedScopes: [] },
		credentials: { mode: "brokered", urlSecrets: [] },
		permissions: {},
		dataClasses: [channel ? `${gmail ? "gmail" : "slack"}.content` : "draft.content"],
		license: "Apache-2.0",
		egress: { profile: profiles[id] },
		...(channel ? { send: { render: gmail ? "gmail-rfc5322" : "slack-postmessage" } } : {}),
	};
}

const sha512 = (bytes: Uint8Array): string =>
	`sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** One plugin packed as the hub installs it, with its unscoped id. Undefined leaves a file out. */
export function pluginArchive(
	id: PluginId,
	changes: Readonly<Record<string, string | Buffer | undefined>> = {},
): Buffer {
	const manifest = { ...pluginManifest(id), id };
	const files: Record<string, string | Buffer | undefined> = {
		"package.json": JSON.stringify({ name: `@draftyak/${id}`, version: "0.0.0", type: "module" }),
		"draftyak.plugin.json": JSON.stringify(manifest),
		"dist/index.mjs": "export {};\n",
		...changes,
	};
	return gzipSync(
		tar(
			// The archive writer copies bytes as well as text.
			Object.entries(files).flatMap(([name, data]) =>
				data === undefined ? [] : [{ name: `package/${name}`, data: data as string }],
			),
		),
	);
}

export function put(root: string, file: string, content: string | Uint8Array): void {
	const target = path.join(root, file);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function records(files: Readonly<Record<string, string>>): FileRecord[] {
	return Object.entries(files).map(([file, content]) => ({
		path: file,
		sha256: hash(Buffer.from(content)),
		bytes: Buffer.byteLength(content),
	}));
}

function payload(root: string, files: Readonly<Record<string, string>>) {
	for (const [file, content] of Object.entries(files)) put(root, file, content);
	return { root, files: records(files) };
}

/** Add the five plugin archives, then sign the tree with the release tool and a throwaway key. */
async function signStage(stage: string): Promise<void> {
	const bundles = pluginIds.map((id) => {
		const archive = `plugins/${id}.tgz`;
		const bytes = pluginArchive(id);
		put(stage, archive, bytes);
		return {
			id,
			archive,
			package: {
				name: `@draftyak/${id}`,
				version: "0.0.0",
				integrity: sha512(bytes),
				entry: "dist/index.mjs",
			},
		};
	});
	rmSync(path.join(stage, stageInventory));
	put(stage, stageInventory, JSON.stringify(inventoryOf(stage)));
	const builder = new NativeAppReleaseBuilder(stage);
	try {
		await finalizeNativeAppReleaseFromBundle(
			builder,
			JSON.parse(readFileSync(path.join(stage, "bundle.json"), "utf8")),
			bundles,
			generateKeyPairSync("ed25519").privateKey,
		);
	} finally {
		await builder.close();
	}
}

export const signedData = (files: ReadonlyMap<string, Buffer>): NativeAppReleaseManifest =>
	JSON.parse(String(files.get(releaseManifest)));

const recordsOf = (files: ReadonlyMap<string, Buffer>, left: readonly string[]): FileRecord[] =>
	[...files]
		.filter(([file]) => !left.includes(file))
		.map(([file, bytes]) => ({ path: file, sha256: hash(bytes), bytes: bytes.length }))
		.sort((a, b) => (a.path < b.path ? -1 : 1));

interface Signing {
	/** Changes to the release manifest itself. */
	readonly change?: object;
	/** What lies beside the signed tree: the installers, the notices and their SBOM. */
	readonly beside?: readonly string[];
	/** False keeps the inventory.json that a case brings. */
	readonly describe?: boolean;
}

/**
 * Describe and sign a changed tree again in the order of a release: inventory.json, then the
 * release manifest. The signature stays the old one, which the guard cannot see.
 */
export function signAgain(
	files: Map<string, Buffer>,
	{
		change = {},
		beside = [...noticeFiles, ...desktopTargets.map(({ installer }) => installer)],
		describe = true,
	}: Signing = {},
): void {
	const unsigned = [...beside, releaseManifest, releaseSignature];
	if (describe) {
		const rows = recordsOf(files, [...unsigned, stageInventory]);
		files.set(stageInventory, Buffer.from(JSON.stringify({ schemaVersion: 1, files: rows })));
	}
	const release = { ...signedData(files), ...change };
	const bundles = release.bundles.map((bundle) => {
		const bytes = files.get(bundle.archive);
		return bytes ? { ...bundle, package: { ...bundle.package, integrity: sha512(bytes) } } : bundle;
	});
	const signed = { ...release, bundles, files: recordsOf(files, unsigned) };
	files.set(releaseManifest, Buffer.from(canonicalize(signed)));
}

export interface DesktopStage {
	readonly stage: string;
	readonly node: string;
	readonly source: NodeSource;
}

/** Stage and sign synthetic inputs with the real tools, then add an installer and notices. */
export async function buildDesktopStage(
	root: string,
	target: DesktopTarget,
): Promise<DesktopStage> {
	const { platform, arch } = target;
	const hub = payload(path.join(root, "hub"), {
		"hub.mjs": "export {};\n",
		"spa/index.html": "<!doctype html><title>Fixture</title>\n",
		...Object.fromEntries(HUB_MIGRATION_FILES.map((file) => [file, "SELECT 1;\n"])),
		...Object.fromEntries(
			pluginIds.flatMap((id) => [
				[`plugins/${id}/draftyak.plugin.json`, JSON.stringify(pluginManifest(id))],
				[`plugins/${id}/package.json`, JSON.stringify({ name: `@draftyak/${id}` })],
				[`plugins/${id}/dist/index.mjs`, "export {};\n"],
			]),
		),
	});
	const cli = payload(path.join(root, "cli"), {
		"main.mjs": "export const main = async () => 0;\n",
		"package.json": '{"type":"module"}\n',
	});
	const nativeFiles: Record<string, string> = {
		...Object.fromEntries(NATIVE_REQUIRED.map((file) => [file, `synthetic ${file}`])),
		"package.json": JSON.stringify({
			name: NATIVE_NAME,
			version: NATIVE_VERSION,
			main: "lib/index.js",
		}),
		"binding.gyp": JSON.stringify({ defines: ["NAPI_VERSION=10"] }),
	};
	const nativeArchive = gzipSync(
		tar(Object.entries(nativeFiles).map(([name, data]) => ({ name: `package/${name}`, data }))),
	);
	put(root, "native.tgz", nativeArchive);

	const windows = platform === "win";
	const node = windows ? "node.exe" : "node";
	const folder = `node-v${nodeVersion}-${platform}-${arch}`;
	const entries = [
		{ name: `${folder}/${windows ? node : `bin/${node}`}`, data: `synthetic ${folder}` },
		{ name: `${folder}/LICENSE`, data: "synthetic Node license" },
	];
	const nodeArchive = windows ? zip(entries) : gzipSync(tar(entries));
	const archiveName = `${folder}.${windows ? "zip" : "tar.gz"}`;
	const nodeRoot = path.join(root, "node");
	put(nodeRoot, archiveName, nodeArchive);
	put(nodeRoot, "SHASUMS256.txt", `${hash(nodeArchive)}  ${archiveName}\n`);
	put(nodeRoot, "SHASUMS256.txt.sig", "synthetic signature");

	const stage = path.join(root, "stage");
	await bundle(
		{
			schemaVersion: 1,
			version,
			target: { platform, arch },
			hub,
			cli,
			native: { archive: path.join(root, "native.tgz"), files: records(nativeFiles) },
			node: { root: nodeRoot },
		},
		stage,
		{
			signature: async () => "synthetic signer",
			nativeIntegrity: sha512(nativeArchive),
		},
	);
	await signStage(stage);
	put(stage, target.installer, "synthetic installer, never executed");
	const [notices, sbom] = noticeFiles;
	put(stage, notices, "Component: pkg:generic/example@1.0.0\nMIT\n");
	put(
		stage,
		sbom,
		JSON.stringify({
			bomFormat: "CycloneDX",
			specVersion: "1.6",
			components: [
				{
					"bom-ref": "pkg:generic/example@1.0.0",
					name: "example",
					version: "1.0.0",
					licenses: [{ license: { id: "MIT" } }],
				},
			],
		}),
	);
	return { stage, node, source: { root: nodeRoot, platform, arch } };
}

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
	bundle,
	NATIVE_NAME,
	NATIVE_REQUIRED,
	NATIVE_VERSION,
	parseSpec,
} from "../../../bundle-hub/src/bundle.ts";
import { HUB_MIGRATION_FILES } from "../../../bundle-hub/src/hub-migrations.ts";
import { digest, inventoryOf } from "../../../bundle-hub/src/inventory.ts";
import { tar, zip } from "../../../fetch-node/test/archives.ts";
import type { InstallerTarget } from "../../src/targets.ts";

export type Json = Record<string, unknown>;

// The desktop pilot's plugins. A stage has the two files that describe each.
const PLUGINS = [
	"channel-gmail",
	"channel-slack",
	"ai-messages-api",
	"ai-responses-api",
	"ai-chat-completions",
];

export function put(root: string, file: string, data: string | Uint8Array): void {
	const destination = path.join(root, file);
	mkdirSync(path.dirname(destination), { recursive: true });
	writeFileSync(destination, data);
}

export const readJson = (root: string, file: string): Json =>
	JSON.parse(readFileSync(path.join(root, file), "utf8")) as Json;

// The file readers refuse a path behind a link, as the system's temporary folder can be, and any
// spelling but the disk's own, like the c:\ of some terminals.
export const scratchFolder = (): string =>
	realpathSync.native(mkdtempSync(path.join(import.meta.dirname, "..", ".tmp-installers-")));

function payload(root: string, files: Readonly<Record<string, string>>) {
	const rows = Object.entries(files).map(([file, data]) => {
		put(root, file, data);
		return { path: file, sha256: digest(Buffer.from(data)), bytes: Buffer.byteLength(data) };
	});
	return { root, files: rows };
}

/** A release stage as bundle-hub writes it, from synthetic inputs that are never run. */
export async function makeStage(parent: string, target: InstallerTarget): Promise<string> {
	const { platform, arch } = target;
	const inputs = mkdtempSync(path.join(parent, "inputs-"));
	const native: Record<string, string> = Object.fromEntries(
		NATIVE_REQUIRED.map((file) => [file, `synthetic native fixture: ${file}`]),
	);
	native["package.json"] = JSON.stringify({
		name: NATIVE_NAME,
		version: NATIVE_VERSION,
		main: "lib/index.js",
	});
	native["binding.gyp"] = JSON.stringify({ defines: ["NAPI_VERSION=10"] });
	const packed = gzipSync(
		tar(Object.entries(native).map(([name, data]) => ({ name: `package/${name}`, data }))),
	);
	writeFileSync(path.join(inputs, "native.tgz"), packed);
	const versions = readJson(path.join(import.meta.dirname, "../../../fetch-node"), "versions.json");
	const folder = `node-v${versions.bundled}-${platform}-${arch}`;
	const binary = platform === "win" ? "node.exe" : "bin/node";
	const entries = [
		{ name: `${folder}/${binary}`, data: "synthetic Node fixture, not executable" },
		{ name: `${folder}/LICENSE`, data: "synthetic Node license" },
	];
	const archive = `${folder}.${platform === "win" ? "zip" : "tar.gz"}`;
	const bytes = platform === "win" ? zip(entries) : gzipSync(tar(entries));
	put(inputs, `node/${archive}`, bytes);
	put(inputs, "node/SHASUMS256.txt", `${digest(bytes)}  ${archive}\n`);
	put(inputs, "node/SHASUMS256.txt.sig", "synthetic signature");
	const spec = parseSpec(
		{
			schemaVersion: 1,
			version: "0.1.0",
			target: { platform, arch },
			hub: payload(path.join(inputs, "hub"), {
				"hub.mjs": "export const hub = 'fixture-only';\n",
				...Object.fromEntries(
					PLUGINS.flatMap((id) => [
						[`plugins/${id}/draftyak.plugin.json`, JSON.stringify({ id })],
						[`plugins/${id}/package.json`, JSON.stringify({ name: `@draftyak/${id}` })],
					]),
				),
				"spa/index.html": "<!doctype html><title>Fixture</title>\n",
				...Object.fromEntries(HUB_MIGRATION_FILES.map((file) => [file, "SELECT 1;\n"])),
			}),
			cli: payload(path.join(inputs, "cli"), {
				"main.mjs": "export const main = async () => 0;\n",
				"package.json": '{"type":"module"}\n',
			}),
			native: {
				archive: "native.tgz",
				files: payload(path.join(inputs, "native"), native).files,
			},
			node: { root: "node" },
		},
		inputs,
	);
	const output = path.join(parent, `made-${platform}`);
	await bundle(spec, output, {
		signature: async () => "synthetic-test-signer",
		nativeIntegrity: `sha512-${createHash("sha512").update(packed).digest("base64")}`,
	});
	rmSync(inputs, { recursive: true });
	return output;
}

/** Gives a changed stage a matching inventory, so that only the change itself can be refused. */
export function reseal(root: string, emptyDirectories: readonly string[] = []): void {
	rmSync(path.join(root, "inventory.json"), { force: true });
	put(root, "inventory.json", JSON.stringify(inventoryOf(root, emptyDirectories)));
}

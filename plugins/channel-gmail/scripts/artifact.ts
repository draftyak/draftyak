import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { canonicalize } from "@draftyak/protocol/jcs";
import { build } from "tsdown";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";

const root = path.resolve(import.meta.dirname, "..");
const ENTRY = "main.mjs";

/** The sealed package a release pins: its bytes, and the lock an installer checks them against. */
export interface GmailArtifact {
	readonly archive: Buffer;
	readonly lock: {
		readonly name: string;
		readonly version: string;
		readonly integrity: string;
		readonly entry: string;
	};
}

/** The whole plugin and its libraries as one module, so an installed copy resolves no package. */
async function bundle(): Promise<Buffer> {
	const outDir = await mkdtemp(path.join(await realpath(os.tmpdir()), "draftyak-gmail-build-"));
	try {
		await build({
			cwd: root,
			config: false,
			tsconfig: false,
			entry: { main: "src/main.ts" },
			outDir,
			format: "esm",
			platform: "node",
			fixedExtension: true,
			deps: { alwaysBundle: [/.*/] },
			dts: false,
			sourcemap: false,
			clean: false,
			exports: false,
			report: false,
			logLevel: "warn",
			failOnWarn: true,
		});
		if ((await readdir(outDir)).join() !== ENTRY) throw new Error("Expected one bundled module");
		return await readFile(path.join(outDir, ENTRY));
	} finally {
		await rm(outDir, { recursive: true, force: true });
	}
}

/** An npm package archive without times, owners or platform marks: equal files, equal bytes. */
function tarball(files: Readonly<Record<string, Buffer>>): Buffer {
	const blocks: Buffer[] = [];
	for (const [name, content] of Object.entries(files)) {
		const header = Buffer.alloc(512);
		const octal = (value: number, at: number, digits: number): void => {
			header.write(value.toString(8).padStart(digits, "0"), at, "ascii");
		};
		header.write(`package/${name}`, 0, 100, "ascii");
		octal(0o644, 100, 7);
		octal(0, 108, 7);
		octal(0, 116, 7);
		octal(content.length, 124, 11);
		octal(0, 136, 11);
		// The checksum counts its own field as eight spaces and ends in a NUL and a space.
		header.fill(" ", 148, 156);
		header.write("0", 156, "ascii");
		header.write("ustar", 257, "ascii");
		header.write("00", 263, "ascii");
		octal(
			header.reduce((sum, byte) => sum + byte, 0),
			148,
			6,
		);
		header[154] = 0;
		blocks.push(header, content, Buffer.alloc(-content.length & 511));
	}
	// Stored, since what zlib compresses to depends on the processor and version it runs on.
	const archive = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), { level: 0 });
	// zlib writes the operating system of the machine it runs on here; 255 is "unknown".
	archive[9] = 255;
	return archive;
}

export async function buildGmailArtifact(): Promise<GmailArtifact> {
	const name = "@draftyak/channel-gmail";
	const { version } = GMAIL_PLUGIN_MANIFEST;
	const json = (value: unknown): Buffer => Buffer.from(canonicalize(value));
	const archive = tarball({
		"package.json": json({ name, version, type: "module" }),
		"draftyak.plugin.json": json(GMAIL_PLUGIN_MANIFEST),
		[ENTRY]: await bundle(),
	});
	const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
	return { archive, lock: { name, version, integrity, entry: ENTRY } };
}

if (import.meta.main) {
	const { archive, lock } = await buildGmailArtifact();
	const directory = path.join(root, "dist", "artifact");
	await mkdir(directory, { recursive: true });
	await writeFile(path.join(directory, "channel-gmail.tgz"), archive);
	await writeFile(path.join(directory, "channel-gmail.lock.json"), `${canonicalize(lock)}\n`);
}

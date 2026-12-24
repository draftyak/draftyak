import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { type BundleSpec, bundle, NATIVE_REQUIRED } from "../src/bundle.ts";
import { HUB_MIGRATION_FILES } from "../src/hub-migrations.ts";
import { HubModuleClosureError } from "../src/hub-module-closure.ts";
import type { FileRecord } from "../src/inventory.ts";
import { pilotPluginFixture } from "./helpers/pilot-plugins-fixture.ts";

function unexpectedRefusal(failure: unknown): string | undefined {
	if (failure instanceof HubModuleClosureError) return undefined;
	if (failure === undefined) return "no-error";
	if (!(failure instanceof Error)) return "non-error";
	switch (failure.message) {
		case "payload directory alias refused":
			return "directory-alias";
		case "payload link refused":
		case "input or output path contains a link":
			return "link-refused";
		case "payload directory changed":
			return "directory-changed";
		case "Invalid staged Hub relative module closure":
			return "closure-type-mismatch";
		default:
			return "unexpected-error";
	}
}

it("refuses a missing relative Hub chunk before Node verification and removes private staging", async () => {
	const parent = realpathSync.native(import.meta.dirname);
	const root = mkdtempSync(path.join(parent, ".tmp-hub-closure-"));
	if (path.dirname(root) !== parent) throw new Error("DYTEST fixture cleanup path changed");
	try {
		const hubRoot = path.join(root, "hub-input");
		const nodeRoot = path.join(root, "node-input");
		const output = path.join(root, "candidate");
		mkdirSync(hubRoot);
		mkdirSync(nodeRoot);
		const files: FileRecord[] = [];
		const put = (file: string, text: string): void => {
			const bytes = Buffer.from(text, "utf8");
			const target = path.join(hubRoot, file);
			mkdirSync(path.dirname(target), { recursive: true });
			writeFileSync(target, bytes);
			files.push({
				path: file,
				bytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			});
		};
		put("hub.mjs", 'import "./chunk.mjs";');
		put("spa/index.html", "<!doctype html><title>DYTEST synthetic staging input</title>");
		for (const [file, text] of Object.entries(pilotPluginFixture())) put(file, text);
		for (const file of HUB_MIGRATION_FILES) put(file, "-- DYTEST synthetic migration input\n");
		writeFileSync(path.join(nodeRoot, "SHASUMS256.txt"), "DYTEST signature sentinel input\n");
		writeFileSync(path.join(nodeRoot, "SHASUMS256.txt.sig"), "DYTEST synthetic signature\n");
		const unusedNative = Buffer.from("DYTEST unused native inventory metadata\n");
		const spec: BundleSpec = {
			schemaVersion: 1,
			version: "0.0.0-dytest",
			target: { platform: "win", arch: "x64" },
			hub: { root: hubRoot, files },
			native: {
				archive: path.join(root, "unused-native.tgz"),
				files: NATIVE_REQUIRED.map((file) => ({
					path: file,
					bytes: unusedNative.length,
					sha256: createHash("sha256").update(unusedNative).digest("hex"),
				})),
			},
			node: { root: nodeRoot },
		};
		expect(files.some((file) => file.path === "chunk.mjs")).toBe(false);
		expect(existsSync(path.join(hubRoot, "chunk.mjs"))).toBe(false);
		let signatureCalls = 0;
		const signatureSentinel = new Error("DYTEST Node signature callback reached");
		signatureSentinel.name = "DytestNodeSignatureReached";
		let failure: unknown;
		try {
			await bundle(spec, output, {
				signature: async () => {
					signatureCalls += 1;
					throw signatureSentinel;
				},
			});
		} catch (error) {
			failure = error;
		}
		const closureRefusal = failure instanceof HubModuleClosureError;
		expect({
			closureRefusal,
			unexpectedRefusal: unexpectedRefusal(failure),
			message: failure instanceof HubModuleClosureError ? failure.message : undefined,
			signatureCalls,
			signatureSentinelReached: failure === signatureSentinel,
			outputExists: existsSync(output),
			privateStages: readdirSync(root).filter((name) => name.startsWith(".bundle-hub-")),
		}).toEqual({
			closureRefusal: true,
			unexpectedRefusal: undefined,
			message: "Invalid staged Hub relative module closure",
			signatureCalls: 0,
			signatureSentinelReached: false,
			outputExists: false,
			privateStages: [],
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

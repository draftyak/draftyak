import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readBoundedRegularFile } from "@draftyak/bounded-files";
import { parseStrict } from "@draftyak/protocol/jcs";
import {
	attachReleaseSignature,
	HandoverError,
	releasePublicKey,
	requestReleaseSignature,
	SIGNING_FILE,
	type SigningRequest,
} from "./handover.ts";
import { MAX_MANIFEST_BYTES } from "./manifest.ts";

const COMPARE_FILE = "compare.txt";

const usage = `usage: node tools/native-app-release/src/cli.ts <command>
  request --stage <folder> --plugins <plugins.json> --out <new folder>
    Measures a finished stage and stops for the owner's signature. <new folder> gets
    ${SIGNING_FILE}, the exact bytes to sign, and ${COMPARE_FILE}, what to compare first.
    The stage does not change.
  attach --stage <folder> --request <folder> --signature <file> --public-key <file>
    Checks that the signature fits the key, the request and the stage. Then it adds
    release.manifest.json and release.signature to the stage.
  <plugins.json> lists the five plugin archives in the stage as the release manifest does.
  Neither command takes a private key.`;

function input(file: string, label: string, maximum: number): Buffer {
	try {
		const name = realpathSync.native(path.resolve(file));
		return readBoundedRegularFile(name, { maximum, minimum: 1 });
	} catch {
		throw new HandoverError(`${label} is not a readable file of 1 to ${maximum} bytes`);
	}
}

/** The folder as the disk spells it, which the file readers insist on. */
function folder(value: string, label: string): string {
	try {
		return realpathSync.native(path.resolve(value));
	} catch {
		throw new HandoverError(`${label} must be an existing folder`);
	}
}

function required(values: Readonly<Record<string, string | undefined>>, ...names: string[]) {
	const missing = names.find((name) => !values[name]);
	if (missing !== undefined) throw new HandoverError(`--${missing} is required`);
	return names.map((name) => values[name] ?? "");
}

async function writeRequest(out: string, { bytes, comparison }: SigningRequest): Promise<void> {
	const work = await mkdtemp(path.join(path.dirname(out), ".release-"));
	try {
		await writeFile(path.join(work, SIGNING_FILE), bytes, { flag: "wx" });
		await writeFile(path.join(work, COMPARE_FILE), comparison, { flag: "wx" });
		if (existsSync(out)) throw new HandoverError("--out appeared while the stage was read");
		await rename(work, out);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}

async function request(values: Readonly<Record<string, string | undefined>>): Promise<string> {
	const [stage = "", plugins = "", target = ""] = required(values, "stage", "plugins", "out");
	const root = folder(stage, "--stage");
	const out = path.join(
		folder(path.dirname(path.resolve(target)), "the folder of --out"),
		path.basename(target),
	);
	if (existsSync(out)) throw new HandoverError("--out must be a new folder");
	const within = path.relative(root, out);
	if (within !== ".." && !within.startsWith(`..${path.sep}`) && !path.isAbsolute(within))
		throw new HandoverError("--out must not be inside the stage");
	let bundles: unknown;
	try {
		bundles = parseStrict(input(plugins, "--plugins", MAX_MANIFEST_BYTES));
	} catch (error) {
		if (error instanceof HandoverError) throw error;
		throw new HandoverError("--plugins is not valid JSON");
	}
	const made = await requestReleaseSignature(root, bundles);
	await writeRequest(out, made);
	return `${made.comparison}\nCompare these lines, then have the owner sign ${SIGNING_FILE} offline.`;
}

async function attach(values: Readonly<Record<string, string | undefined>>): Promise<string> {
	const [stage = "", from = "", signature = "", key = ""] = required(
		values,
		"stage",
		"request",
		"signature",
		"public-key",
	);
	const { version, platform, arch } = await attachReleaseSignature(
		folder(stage, "--stage"),
		input(path.join(from, SIGNING_FILE), `${SIGNING_FILE} in --request`, 2 * MAX_MANIFEST_BYTES),
		input(signature, "--signature", MAX_MANIFEST_BYTES),
		releasePublicKey(input(key, "--public-key", MAX_MANIFEST_BYTES).toString("latin1")),
	);
	return `the stage is signed: DraftYak ${version} for ${platform} ${arch}`;
}

export async function main(argv: readonly string[]): Promise<number> {
	try {
		const text = { type: "string" } as const;
		const { values, positionals } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			allowPositionals: true,
			options: {
				stage: text,
				plugins: text,
				out: text,
				request: text,
				signature: text,
				"public-key": text,
				help: { type: "boolean" },
			},
		});
		const { help, ...paths } = values;
		const [command, ...rest] = positionals;
		if (help) console.log(usage);
		else if (command === "request" && !rest.length) console.log(await request(paths));
		else if (command === "attach" && !rest.length) console.log(await attach(paths));
		else throw new HandoverError(`the command must be request or attach\n${usage}`);
		return 0;
	} catch (error) {
		console.error(`native-app-release: ${reason(error)}`);
		return 1;
	}
}

function reason(error: unknown): string {
	if (error instanceof HandoverError) return error.message;
	const code = error instanceof Error && "code" in error ? String(error.code) : "";
	if (code.startsWith("ERR_PARSE_ARGS")) return (error as Error).message;
	// The system's own messages name whole local paths.
	return `failed${code ? ` with ${code}` : ""}`;
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

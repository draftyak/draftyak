import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalize } from "@draftyak/protocol/jcs";
import { jsonText } from "./json.ts";
import { generate } from "./siwc-l2.ts";

const format = "draftyak.vectors.siwc-l2.v1";
// The closed list of the package's vector files, under its own spec/vectors/.
const files: readonly string[] = [
	"siwc-l2/authorization.json",
	"siwc-l2/codes.json",
	"siwc-l2/routes.json",
	"siwc-l2/values.json",
];
const vectorsDir = path.resolve(import.meta.dirname, "..", "spec", "vectors");

// Writes what changed and removes any other file in the folder, or with `check` only lists them.
export function syncSiwcVectors(check: boolean): string[] {
	const produced = new Map<string, string>();
	for (const { path: file, content } of generate()) {
		if (!files.includes(file)) throw new Error(`${file} isn't one of the package's vector files`);
		if (content.format !== format) throw new Error(`${file} needs the format ${format}`);
		if (produced.has(file)) throw new Error(`${file} is generated twice`);
		canonicalize(content);
		produced.set(file, jsonText(content));
	}
	const drifted: string[] = [];
	for (const [file, text] of produced) {
		const target = path.join(vectorsDir, file);
		if (existsSync(target) && readFileSync(target, "utf8") === text) continue;
		drifted.push(file);
		if (!check) {
			mkdirSync(path.dirname(target), { recursive: true });
			writeFileSync(target, text);
		}
	}
	const folder = path.join(vectorsDir, "siwc-l2");
	const existing = existsSync(folder)
		? readdirSync(folder)
				.filter((name) => name.endsWith(".json"))
				.map((name) => `siwc-l2/${name}`)
		: [];
	for (const file of existing.filter((name) => !produced.has(name))) {
		drifted.push(file);
		if (!check) rmSync(path.join(vectorsDir, file));
	}
	return drifted.toSorted();
}

// node scripts/vectors.ts [--check], accepting the leading `--` that Git Bash passes and PowerShell drops.
if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args[0] === "--") args.shift();
	if (args.some((arg) => arg !== "--check")) {
		console.error("usage: node scripts/vectors.ts [--check]");
		process.exitCode = 2;
	} else {
		const check = args.length > 0;
		const drifted = syncSiwcVectors(check);
		if (drifted.length === 0) console.log("vectors: spec/vectors/siwc-l2 is up to date");
		else if (!check)
			console.log(`vectors: updated ${drifted.map((file) => `spec/vectors/${file}`).join(", ")}`);
		else {
			console.error("vectors: out of date; run node packages/protocol-siwc/scripts/vectors.ts");
			for (const file of drifted) console.error(`  spec/vectors/${file}`);
			process.exitCode = 1;
		}
	}
}

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { generate, Refusal } from "./sbom/generate.ts";
import { message } from "./sbom/input.ts";

const folder = path.resolve(import.meta.dirname, "sbom");
const usage = `usage: pnpm --filter @draftyak/release-guard notices:generate --stage <staged-directory> --out <directory> [--input <shipped.json>] [--repo <repository>]
  Writes THIRD_PARTY_NOTICES and bom.cdx.json for one staged release. Works offline and replaces no file.
  --stage: the tree that tools/bundle-hub wrote. --input: what ships, by default src/sbom/desktop.json.
  No arguments: usage and exit 2. --help: exit 0. Components refused: exit 1. Input errors: exit 2.`;

export function main(argv: readonly string[]): number {
	try {
		const { values } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			options: {
				stage: { type: "string" },
				out: { type: "string" },
				input: { type: "string", default: path.join(folder, "desktop.json") },
				repo: { type: "string", default: path.resolve(import.meta.dirname, "../../..") },
				help: { type: "boolean", short: "h" },
			},
		});
		if (values.help) {
			console.log(usage);
			return 0;
		}
		if (!values.stage || !values.out) {
			console.error(usage);
			return 2;
		}
		const notices = path.resolve(values.out, "THIRD_PARTY_NOTICES");
		const bom = path.resolve(values.out, "bom.cdx.json");
		for (const file of [notices, bom])
			if (existsSync(file)) throw new Error(`${file} already exists`);
		const result = generate({
			repo: path.resolve(values.repo),
			stage: path.resolve(values.stage),
			input: path.resolve(values.input),
			overrides: path.join(folder, "overrides.json"),
		});
		mkdirSync(path.dirname(bom), { recursive: true });
		writeFileSync(notices, result.notices, { flag: "wx" });
		writeFileSync(bom, result.bom, { flag: "wx" });
		console.log(`notices: listed ${result.count} components`);
		return 0;
	} catch (error) {
		console.error(message(error));
		return error instanceof Refusal ? 1 : 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));

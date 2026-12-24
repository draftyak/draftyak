import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exportedSchema } from "@draftyak/protocol/extension";
import * as z from "zod";
import { SIWC_L2_SCHEMAS } from "../src/siwc-l2.ts";
import { jsonText } from "./json.ts";

// The package's one schema file, under its own spec/, made as the protocol package's spec export
// makes its schemas, except that its id names where it lives, not the root spec/, and that its
// text has Biome's layout, since lint checks this folder.
const file = "schemas/siwc-l2-v1.schema.json";
const id = `https://draftyak.com/packages/protocol-siwc/spec/${file}`;
const specDir = path.resolve(import.meta.dirname, "..", "spec");

// Each answer under its own id, so the schema names it under $defs.
const schema: z.ZodType = z
	.union(
		Object.entries(SIWC_L2_SCHEMAS).map(([name, each]) =>
			each.meta({ id: `draftyak.siwc-l2.${name}` }),
		),
	)
	.meta({
		title: "DraftYak Sign in with ChatGPT L2 v1",
		description:
			"The answers of the hub's sign-in call: the authorization and the closed error form. The route, its byte caps and its admission are in the route vector, vectors/siwc-l2/routes.json.",
	});

export function siwcSchemaText(): string {
	const { $schema, $id: _, ...rest } = exportedSchema(file, schema);
	return jsonText({ $schema, $id: id, ...rest });
}

// Writes the schema if it changed and removes any other file in its folder, or with `check` only
// lists them.
export function syncSiwcSchema(check: boolean): string[] {
	const drifted: string[] = [];
	const target = path.join(specDir, file);
	const text = siwcSchemaText();
	if (!existsSync(target) || readFileSync(target, "utf8") !== text) {
		drifted.push(file);
		if (!check) {
			mkdirSync(path.dirname(target), { recursive: true });
			writeFileSync(target, text);
		}
	}
	const folder = path.dirname(target);
	const others = existsSync(folder)
		? readdirSync(folder)
				.filter((name) => name.endsWith(".json"))
				.map((name) => `schemas/${name}`)
				.filter((name) => name !== file)
		: [];
	for (const name of others) {
		drifted.push(name);
		if (!check) rmSync(path.join(specDir, name));
	}
	return drifted.toSorted();
}

// node scripts/schema.ts [--check], accepting the leading `--` that Git Bash passes and PowerShell drops.
if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args[0] === "--") args.shift();
	if (args.some((arg) => arg !== "--check")) {
		console.error("usage: node scripts/schema.ts [--check]");
		process.exitCode = 2;
	} else {
		const check = args.length > 0;
		const drifted = syncSiwcSchema(check);
		if (drifted.length === 0) console.log("schema: spec/schemas is up to date");
		else if (!check)
			console.log(`schema: updated ${drifted.map((name) => `spec/${name}`).join(", ")}`);
		else {
			console.error("schema: out of date; run node packages/protocol-siwc/scripts/schema.ts");
			for (const name of drifted) console.error(`  spec/${name}`);
			process.exitCode = 1;
		}
	}
}

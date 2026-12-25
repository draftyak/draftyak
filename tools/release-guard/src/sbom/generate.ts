import path from "node:path";
import { type CargoRoot, collectCargo } from "./collect-cargo.ts";
import { collectNpm } from "./collect-npm.ts";
import { fixedParts, readStage } from "./fixed-parts.ts";
import { list, message, readJson, record, text } from "./input.ts";
import { licensed, readOverrides } from "./licenses.ts";
import { render } from "./render.ts";

/** Something that ships but can't be listed as it is. Each line of the message names one. */
export class Refusal extends Error {}

interface Shipped {
	readonly npm: readonly string[];
	readonly cargo: CargoRoot;
}

function readShipped(file: string): Shipped {
	const what = path.basename(file);
	const row = record(readJson(file), what, ["schemaVersion", "npm", "cargo"]);
	if (row.schemaVersion !== 1) throw new Error(`${what}: schemaVersion must be 1`);
	const cargo = record(row.cargo, `${what}: cargo`, ["manifest", "features"]);
	const strings = (value: unknown, name: string): readonly string[] => {
		const values = list(value, `${what}: ${name}`).map((item) => text(item, `${what}: ${name}`));
		if (new Set(values).size !== values.length)
			throw new Error(`${what}: ${name} repeats an entry`);
		return values;
	};
	const npm = strings(row.npm, "npm");
	if (npm.length === 0) throw new Error(`${what}: npm is empty`);
	return {
		npm,
		cargo: {
			manifest: text(cargo.manifest, `${what}: manifest`),
			features: strings(cargo.features, "features"),
		},
	};
}

interface Options {
	readonly repo: string;
	// The tree that tools/bundle-hub staged for one target.
	readonly stage: string;
	// Names the shipped workspace packages and the desktop program.
	readonly input: string;
	readonly overrides: string;
}

/**
 * The SBOM and notices of one release, which the release guard checks with code of its own. Throws a
 * Refusal unless every component can be listed.
 */
export function generate({ repo, stage, input, overrides }: Options): {
	readonly bom: string;
	readonly notices: string;
	readonly count: number;
} {
	const shipped = readShipped(input);
	const staged = readStage(stage);
	const reviewed = readOverrides(overrides);
	const { platform, arch } = staged.target;
	const problems: string[] = [];
	const npm = collectNpm(repo, shipped.npm, staged.target, problems);
	const found = [
		...npm,
		...collectCargo(repo, shipped.cargo, staged.target, problems),
		...fixedParts(staged, npm, problems),
	];
	const components = found.flatMap((component) => {
		try {
			return [licensed(component, reviewed)];
		} catch (error) {
			problems.push(`${component.ref}: ${message(error)}`);
			return [];
		}
	});
	if (problems.length > 0) throw new Refusal(problems.join("\n"));
	const release = { version: staged.version, target: `${platform}-${arch}` };
	return { ...render(release, components), count: components.length };
}

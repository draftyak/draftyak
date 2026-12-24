// The advisories crates/deny.toml accepts. cargo-deny matches them by id alone, so this binds each
// one to its exact crate, and all of them to one last day.
import type { CargoGraphProjection } from "./cargo-graph.ts";

export interface KnownAdvisory {
	readonly id: string;
	readonly name: string;
	readonly version: string;
}
export const KNOWN_ADVISORIES_END: number = Date.parse("2027-01-31T23:59:59Z");
export const KNOWN_ADVISORIES: readonly KnownAdvisory[] = [
	{ id: "RUSTSEC-2024-0370", name: "proc-macro-error", version: "1.0.4" },
	{ id: "RUSTSEC-2024-0429", name: "glib", version: "0.18.5" },
];

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index";
const STRICT = ['unmaintained = "all"', 'unsound = "all"', 'yanked = "deny"', "ignore = ["];

// The ids of a strict [advisories] section, one row each; undefined when it is anything else.
function acceptedIds(policy: string): readonly (string | undefined)[] | undefined {
	const sections = policy.split(/^(?=\[)/m).filter((text) => text.startsWith("[advisories]\n"));
	const lines = (sections[0] ?? "")
		.split("\n")
		.slice(1)
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
	if (sections.length !== 1 || lines.at(-1) !== "]") return undefined;
	if (STRICT.some((line, index) => lines[index] !== line)) return undefined;
	return lines
		.slice(STRICT.length, -1)
		.map((line) => /^\{ id = "([^"]+)", reason = "[^"]{20,}" \},$/.exec(line)?.[1]);
}

/** One sentence for everything about the accepted advisories that doesn't fit; none when all do. */
export function knownAdvisoryProblems(
	graph: CargoGraphProjection,
	policy: string,
): readonly string[] {
	const problems: string[] = [];
	const ids = KNOWN_ADVISORIES.map(({ id }) => id);
	if (JSON.stringify(acceptedIds(policy)?.toSorted()) !== JSON.stringify(ids))
		problems.push(`crates/deny.toml must refuse every advisory but exactly ${ids.join(", ")}.`);
	const packages = graph.tuplePayload[3];
	const crates = (Array.isArray(packages) ? packages : []).map((row: unknown): unknown[] =>
		Array.isArray(row) && Array.isArray(row[0]) ? row[0] : [],
	);
	for (const { id, name, version } of KNOWN_ADVISORIES) {
		const locked = crates.filter((crate) => crate[1] === name);
		const [source, , actual] = locked[0] ?? [];
		if (locked.length === 1 && source === REGISTRY && actual === version) continue;
		const found = locked.map((crate) => `${String(crate[2])} from ${String(crate[0])}`);
		problems.push(
			`${id} is accepted only for ${name} ${version} from crates.io; crates/Cargo.lock has ${found.join(" and ") || "none"}.`,
		);
	}
	return problems;
}

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CargoGraphProjection } from "../src/cargo-graph.ts";
import {
	KNOWN_ADVISORIES,
	KNOWN_ADVISORIES_END,
	knownAdvisoryProblems,
} from "../src/known-advisories.ts";

const policy = readFileSync(new URL("../../../crates/deny.toml", import.meta.url), "utf8");
const graphText = readFileSync(
	new URL("./fixtures/mobile-http-approved-graph.json", import.meta.url),
	"utf8",
);

type Crate = [source: string | null, name: string, version: string, path: string | null];
// The approved dependency graph with its crates' identities changed by `edit`.
function graph(edit: (crates: [Crate, ...unknown[]][]) => void = () => {}): CargoGraphProjection {
	const value = JSON.parse(graphText) as { tuplePayload: unknown[] };
	edit(value.tuplePayload[3] as [Crate, ...unknown[]][]);
	return value as unknown as CargoGraphProjection;
}
function row(crates: [Crate, ...unknown[]][], name: string): [Crate, ...unknown[]] {
	const found = crates.filter(([crate]) => crate[1] === name);
	if (found.length !== 1 || !found[0]) throw new Error(`fixture needs one ${name}`);
	return found[0];
}
function replaced(before: string, after: string): string {
	expect(policy.split(before)).toHaveLength(2);
	return policy.replace(before, after);
}
const refusedPolicy = [
	"crates/deny.toml must refuse every advisory but exactly RUSTSEC-2024-0370, RUSTSEC-2024-0429.",
];

describe("the known advisories", () => {
	it("are these two, until the end of January 2027", () => {
		expect(KNOWN_ADVISORIES).toEqual([
			{ id: "RUSTSEC-2024-0370", name: "proc-macro-error", version: "1.0.4" },
			{ id: "RUSTSEC-2024-0429", name: "glib", version: "0.18.5" },
		]);
		expect(new Date(KNOWN_ADVISORIES_END).toISOString()).toBe("2027-01-31T23:59:59.000Z");
	});

	it("fit the repository's policy and the approved dependencies", () => {
		expect(knownAdvisoryProblems(graph(), policy)).toEqual([]);
	});

	it.each(KNOWN_ADVISORIES)("refuse another version of $name", ({ id, name, version }) => {
		const changed = graph((crates) => {
			row(crates, name)[0][2] = "99.0.0";
		});
		expect(knownAdvisoryProblems(changed, policy)).toEqual([
			`${id} is accepted only for ${name} ${version} from crates.io; crates/Cargo.lock has 99.0.0 from registry+https://github.com/rust-lang/crates.io-index.`,
		]);
	});

	it.each(KNOWN_ADVISORIES)("refuse the entry once $name is gone", ({ id, name, version }) => {
		const changed = graph((crates) => {
			crates.splice(crates.indexOf(row(crates, name)), 1);
		});
		expect(knownAdvisoryProblems(changed, policy)).toEqual([
			`${id} is accepted only for ${name} ${version} from crates.io; crates/Cargo.lock has none.`,
		]);
	});

	it.each(KNOWN_ADVISORIES)("refuse a second version of $name", ({ id, name, version }) => {
		const changed = graph((crates) => {
			const [[source], ...rest] = row(crates, name);
			crates.push([[source, name, "99.0.0", null], ...rest]);
		});
		const problems = knownAdvisoryProblems(changed, policy);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`${id} is accepted only for ${name} ${version}`);
		expect(problems[0]).toContain(" and 99.0.0 from ");
	});

	it.each([
		["a Git repository", "git+https://github.com/gtk-rs/gtk-rs-core?rev=0#0"],
		["a local folder", null],
	])("refuse a crate from %s", (_, source) => {
		const changed = graph((crates) => {
			row(crates, "glib")[0][0] = source;
		});
		expect(knownAdvisoryProblems(changed, policy)).toEqual([
			`RUSTSEC-2024-0429 is accepted only for glib 0.18.5 from crates.io; crates/Cargo.lock has 0.18.5 from ${source}.`,
		]);
	});

	const glib = policy.split("\n").find((line) => line.includes("RUSTSEC-2024-0429")) ?? "";
	it.each([
		["a third entry", `${glib}\n`, `${glib}\n${glib.replace("2024-0429", "2026-9999")}\n`],
		["a repeated entry", `${glib}\n`, `${glib}\n${glib}\n`],
		["a missing entry", `${glib}\n`, ""],
		["another advisory in place of one", "RUSTSEC-2024-0429", "RUSTSEC-2026-9999"],
		["an entry without a reason", glib, '    { id = "RUSTSEC-2024-0429" },'],
		["an entry for a whole crate", glib, '    { crate = "glib@0.18.5" },'],
		["unmaintained crates allowed", 'unmaintained = "all"', 'unmaintained = "none"'],
		["unsound crates allowed", 'unsound = "all"', 'unsound = "none"'],
		["yanked versions allowed", 'yanked = "deny"', 'yanked = "allow"'],
		["another advisory list", 'unsound = "all"', 'db-urls = ["https://example.invalid/list"]'],
		["a setting after the entries", "\n]\n\n# Exactly", "\n]\ndb-path = 'x'\n\n# Exactly"],
		["no advisories section", "[advisories]", "[other]"],
		["two advisories sections", "[licenses]", "[advisories]\n[licenses]"],
	])("refuse a policy with %s", (_, before, after) => {
		expect(knownAdvisoryProblems(graph(), replaced(before, after))).toEqual(refusedPolicy);
	});
});

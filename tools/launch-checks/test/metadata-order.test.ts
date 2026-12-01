import { expect, it, vi } from "vitest";
import { checkMetadata } from "../src/metadata.ts";

it("sorts diagnostic files and rules by code unit", () => {
	const ownersFile = ".github/CODEOWNERS";
	const paths = [".github/Z.yml", ".github/\u00e4.yml"];
	const expected = [
		...paths.map((path) => ({ file: ownersFile, rule: `owner review is missing for ${path}` })),
		{ file: "CONTRIBUTING.md", rule: "missing changesets guidance" },
	];
	// This collation puts CONTRIBUTING before .github and the accented path before Z.
	const collator = new Intl.Collator("en-US", { ignorePunctuation: true });
	const localeCompare = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
		this: string,
		other: string,
	) {
		return collator.compare(this, other);
	});
	let problems: ReturnType<typeof checkMetadata>;
	try {
		problems = checkMetadata({
			labels: [],
			chooser: {},
			forms: {},
			codeowners: "",
			pullRequest: "",
			contributing: "",
			trackedPaths: [...paths].reverse(),
		});
	} finally {
		localeCompare.mockRestore();
	}
	const selected = problems.filter(({ file, rule }) =>
		expected.some((problem) => problem.file === file && problem.rule === rule),
	);
	expect(selected).toEqual(expected);
});

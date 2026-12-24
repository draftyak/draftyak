import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Reserved code sits only in the reserved-only roots, which no general package depends on but the
// hub and the web app, each of which loads its reserved package in one connecting file; outside
// them only these documents may carry a reserved name.
const ROOTS: readonly string[] = [
	"apps/hub-siwc/",
	"packages/fakes-siwc/",
	"packages/protocol-siwc/",
	"packages/web-siwc/",
	"plugins/ai-responses-siwc/",
	"spikes/s07-siwc/",
];
const DOCUMENTS: readonly string[] = [
	"docs/roadmap/m7-siwc.md",
	"docs/adr/0009-s07-siwc-sign-in-with-chatgpt.md",
	"docs/runbooks/m7-siwc.md",
];
const LINKS: readonly string[] = [
	"apps/hub/package.json dependencies: @draftyak/hub-siwc",
	"apps/web/package.json dependencies: @draftyak/web-siwc",
];
const RESERVED = /siwc|dynamic[-_]agent/i;
const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

describe("the reserved-only packages", () => {
	it("hold every reserved file, and only the hub and the web app depend on one", () => {
		const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: import.meta.dirname,
			encoding: "utf8",
		}).trim();
		const files = execFileSync("git", ["ls-files", "-z"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\0")
			.filter(Boolean);
		expect(files).toContain("apps/hub-siwc/src/verifier.ts");
		expect(
			files.filter(
				(file) =>
					RESERVED.test(file) &&
					!ROOTS.some((folder) => file.startsWith(folder)) &&
					!DOCUMENTS.includes(file),
			),
		).toEqual([]);
		const manifests = files.filter(
			(file) =>
				(file === "package.json" || /^[^/]+\/[^/]+\/package\.json$/.test(file)) &&
				!RESERVED.test(file),
		);
		expect(manifests).toContain("apps/hub/package.json");
		const dependents = manifests.flatMap((file) => {
			const manifest = JSON.parse(readFileSync(path.join(root, file), "utf8")) as Record<
				string,
				unknown
			>;
			return DEPENDENCY_FIELDS.flatMap((field) =>
				Object.entries((manifest[field] ?? {}) as Record<string, unknown>)
					.filter(([name, spec]) => RESERVED.test(`${name} ${String(spec)}`))
					.map(([name]) => `${file} ${field}: ${name}`),
			);
		});
		expect(dependents).toEqual(LINKS);
	});
});

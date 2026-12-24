import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actionPins, checkWorkflow } from "./workflow-policy.ts";
import { parseYaml } from "./yaml.ts";

const file = ".github/workflows/docs.yml";
const source = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
const uses = (action: string): string => `${action}@${actionPins[action]?.[0]}`;
const script = (name: string, command: string): { run: string } => ({
	run: `pnpm --filter @draftyak/${name} --fail-if-no-match run ${command}`,
});

describe("the docs workflow", () => {
	it("only builds and checks the site, with read access and without a secret", () => {
		expect(parseYaml(source).value).toEqual({
			name: "docs",
			on: {
				pull_request: {
					paths: ["**/*.md", file, "apps/docs/**", "pnpm-lock.yaml", "tools/launch-checks/**"],
				},
				push: { branches: ["main"] },
				workflow_dispatch: null,
			},
			permissions: { contents: "read" },
			concurrency: {
				group: `docs-\${{ github.event.pull_request.number || github.ref }}`,
				"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
			},
			env: { DO_NOT_TRACK: "1", TURBO_TELEMETRY_DISABLED: "1" },
			jobs: {
				docs: {
					"runs-on": "ubuntu-24.04",
					"timeout-minutes": 15,
					steps: [
						{ uses: uses("actions/checkout"), with: { "persist-credentials": false } },
						{ uses: uses("actions/setup-node"), with: { "node-version-file": ".node-version" } },
						{ uses: uses("pnpm/action-setup"), with: { cache: true } },
						{ run: "pnpm install --frozen-lockfile" },
						script("docs", "typecheck"),
						script("docs", "test"),
						script("docs", "build"),
						script("launch-checks", "docs"),
					],
				},
			},
		});
	});

	const step = (...lines: string[]): string => [source.trimEnd(), ...lines, ""].join("\n");
	it.each([
		[
			"Pages access",
			source.replace("  contents: read", "  contents: read\n  pages: write"),
			"top-level permissions must be exactly",
		],
		[
			"Pages access for its job",
			source.replace("    timeout-minutes:", "    permissions: write-all\n    timeout-minutes:"),
			"job permissions may only be",
		],
		[
			"a deployment",
			step(`      - uses: actions/deploy-pages@${"0".repeat(40)} # v5.0.0`),
			"actions/deploy-pages is not in the pinned actions table",
		],
		[
			"an upload of the site",
			step(
				`      - uses: ${uses("actions/upload-artifact")} # ${actionPins["actions/upload-artifact"]?.[1]}`,
				"        with:",
				"          path: apps/docs/dist",
			),
			"upload-artifact may only upload",
		],
	])("is refused with %s", (_, changed, problem) => {
		expect(checkWorkflow(file, source, "1.95.0")).toEqual([]);
		const problems = checkWorkflow(file, changed, "1.95.0");
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(problem);
	});
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actionPins, checkWorkflow } from "./workflow-policy.ts";
import { parseYaml } from "./yaml.ts";

const file = ".github/workflows/docs.yml";
const read = (name: string): string =>
	readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
const source = read(file);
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
						{
							uses: uses("actions/setup-node"),
							with: { "node-version": read(".node-version").trim() },
						},
						{ name: "Reserved paths and execution inputs", run: "node tools/verify/gate.ts" },
						{ name: "Pre-install script check", run: "node tools/verify/preinstall.ts" },
						{
							uses: uses("pnpm/action-setup"),
							with: { cache: `\${{ github.ref == 'refs/heads/main' }}` },
						},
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
	const list = "docs must run after the reserved gate exactly its reviewed list of steps";
	it.each([
		[
			"Pages access",
			source.replace("  contents: read", "  contents: read\n  pages: write"),
			["top-level permissions must be exactly"],
		],
		[
			"Pages access for its job",
			source.replace("    timeout-minutes:", "    permissions: write-all\n    timeout-minutes:"),
			["job permissions may only be"],
		],
		[
			"a deployment",
			step(`      - uses: actions/deploy-pages@${"0".repeat(40)} # v5.0.0`),
			[list, "actions/deploy-pages is not in the pinned actions table"],
		],
		[
			"an upload of the site",
			step(
				`      - uses: ${uses("actions/upload-artifact")} # ${actionPins["actions/upload-artifact"]?.[1]}`,
				"        with:",
				"          path: apps/docs/dist",
			),
			[list, "upload-artifact may only upload"],
		],
		[
			"a secret",
			source.replace(
				"run build\n",
				`run build\n        env:\n          KEY: \${{ secrets.KEY }}\n`,
			),
			[list, "step env may hold only names the reviewed workflows give a step"],
		],
		[
			"a run on pull_request_target",
			source.replace("  pull_request:\n", "  pull_request_target:\n"),
			["pull_request_target is not allowed", "on must stay exactly as reviewed"],
		],
		[
			"a gate whose refusal is ignored",
			source.replace("verify/gate.ts\n", "verify/gate.ts\n        continue-on-error: true\n"),
			["reserved gate step may set only its name and run"],
		],
		[
			"a cache that a pull request saves",
			source.replace(/cache: .+/, "cache: true"),
			[list, "may save a cache only on main's runs"],
		],
		[
			"a build through Turbo",
			source.replace(script("docs", "build").run, "pnpm build --filter=@draftyak/docs"),
			[list],
		],
	])("is refused with %s", (_, changed, reasons) => {
		expect(checkWorkflow(file, source, "1.95.0")).toEqual([]);
		expect(checkWorkflow(file, changed, "1.95.0")).toEqual(
			reasons.map((reason) => expect.stringContaining(reason)),
		);
	});
});

// @vitest-environment node
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reactPlugins } from "../../config/react-plugins.mjs";
import { verifyBrowserBundle } from "../../scripts/verify-build.ts";

const ENTRY = "dytest-review-entry";
const source = (name: string): string =>
	JSON.stringify(fileURLToPath(new URL(`../../src/approvals/${name}`, import.meta.url)));

beforeEach(() => vi.stubEnv("NODE_ENV", "production"));
afterEach(() => vi.unstubAllEnvs());

it("builds the view, its controller and its two reads without anything from Node", async () => {
	const result = await build({
		configFile: false,
		mode: "production",
		root: fileURLToPath(new URL("../..", import.meta.url)),
		envDir: false,
		logLevel: "silent",
		plugins: [
			{
				name: "dytest-review-entry",
				enforce: "pre",
				resolveId: (id: string) => (id.endsWith(ENTRY) ? `\0${ENTRY}` : null),
				load: (id: string) =>
					id === `\0${ENTRY}`
						? [
								`export { ReviewView } from ${source("ReviewView.tsx")};`,
								`export { createReviewController } from ${source("review-controller.ts")};`,
								`export { createReviewReaders } from ${source("review-client.ts")};`,
							].join("\n")
						: null,
			},
			...reactPlugins(),
		],
		build: {
			write: false,
			lib: { entry: ENTRY, formats: ["es"], fileName: "review-view" },
			rolldownOptions: { external: [/^react(?:\/.*)?$/] },
		},
	});
	const outputs = Array.isArray(result) ? result : [result];
	const chunks = outputs.flatMap((output) => {
		if (!("output" in output)) throw new Error("DYTEST expected a completed browser build");
		return output.output.filter((entry) => entry.type === "chunk");
	});
	expect(chunks).toHaveLength(1);
	for (const chunk of chunks) {
		expect(chunk.exports.toSorted()).toEqual([
			"ReviewView",
			"createReviewController",
			"createReviewReaders",
		]);
		verifyBrowserBundle(chunk.code, chunk.imports, chunk.dynamicImports);
	}
}, 30_000);

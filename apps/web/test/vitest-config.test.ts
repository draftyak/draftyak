// @vitest-environment node
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLUGIN_MISSING, tierFiles, tierFromMode, vitestConfig } from "../../../vitest.shared.ts";
import config from "../vitest.config.ts";

const modes = ["test", "heavy", "live", "device"] as const;
const component = "src/features/ai-reliability/ReliabilityNotice";

function modesRunning(file: string): readonly string[] {
	return modes.filter((mode) => {
		const { include = [], exclude = [] } = config({ command: "serve", mode }).test ?? {};
		// The shared plugin puts the tier's glob in its placeholder's place once Vitest runs.
		const matched = (patterns: readonly string[]): boolean =>
			patterns
				.map((pattern) => (pattern === PLUGIN_MISSING ? tierFiles[tierFromMode(mode)] : pattern))
				.some((pattern) => path.posix.matchesGlob(file, pattern));
		return matched(include) && !matched(exclude);
	});
}

describe("web test tiers", () => {
	it("runs a component test beside its component in the unit tier only", () => {
		const file = `${component}.test.tsx`;
		expect(existsSync(path.resolve(import.meta.dirname, "..", file))).toBe(true);
		expect(modesRunning(file)).toEqual(["test"]);
	});

	it.each(["heavy", "live", "device"])("keeps %s component tests out of the unit tier", (tier) => {
		expect(modesRunning(`${component}.${tier}.test.tsx`)).toEqual([tier]);
		expect(modesRunning(`test/example.${tier}.test.ts`)).toEqual([tier]);
	});

	it.each(modes)("keeps every shared exclusion in %s runs", (mode) => {
		const shared = vitestConfig({ command: "serve", mode }).test?.exclude ?? [];
		expect(shared).toContain("**/node_modules/**");
		expect(config({ command: "serve", mode }).test?.exclude).toEqual(
			expect.arrayContaining(shared),
		);
	});
});

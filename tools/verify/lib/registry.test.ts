import { mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProfiles, loadSteps, type Step } from "./registry.ts";

const here = path.resolve(import.meta.dirname, "..");
const steps = await loadSteps(path.join(here, "steps"));
const profiles = await loadProfiles(path.join(here, "profiles"));

function selected(profile: string, among: readonly string[], from = steps): string[] {
	const chosen = profiles.find((candidate) => candidate.name === profile)?.select(from) ?? [];
	return chosen.map((step) => step.name).filter((name) => among.includes(name));
}

describe("steps and profiles", () => {
	it.each(["NaN", "Infinity", "-Infinity"])("rejects a step with order %s", async (order) => {
		const dir = mkdtempSync(path.join(tmpdir(), "draftyak-verify-step-order-"));
		const file = path.join(dir, "sample.ts");
		try {
			writeFileSync(
				file,
				`export const step = { name: "sample", order: ${order}, profiles: ["default"], run: async () => ({ status: "passed" }) };`,
			);
			await expect(loadSteps(dir)).rejects.toThrow('must export a step named "sample"');
		} finally {
			rmSync(file, { force: true });
			rmdirSync(dir);
		}
	});

	it("has the default, cheap and docs profiles", () => {
		expect(profiles.map((profile) => profile.name)).toEqual(
			expect.arrayContaining(["cheap", "default", "docs"]),
		);
	});

	it("runs lint, typecheck, test and build in that order by default", () => {
		const expected = ["lint", "typecheck", "test", "build"];
		expect(selected("default", expected)).toEqual(expected);
	});

	it.each(["default", "m0"])("breaks ties in %s by name, not by the host's locale", (profile) => {
		const tied = ["b", "a", "Z"].map(
			(name): Step => ({
				name,
				order: 10,
				profiles: ["default"],
				run: async () => ({ status: "passed" }),
			}),
		);
		expect(selected(profile, ["Z", "a", "b"], tied)).toEqual(["Z", "a", "b"]);
	});

	it("leaves build out of the cheap profile", () => {
		expect(selected("cheap", ["lint", "typecheck", "test", "build"])).toEqual([
			"lint",
			"typecheck",
			"test",
		]);
	});

	it("imports only node: built-ins and relative files, so verify runs before pnpm install", () => {
		const files = ["lib", "steps", "profiles"].flatMap((dir) =>
			readdirSync(path.join(here, dir))
				.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
				.map((file) => path.join(dir, file)),
		);
		const bare = ["verify.ts", ...files].flatMap((file) =>
			[
				...readFileSync(path.join(here, file), "utf8").matchAll(
					/\b(?:from|import)\s*\(?\s*["']([^"']+)/g,
				),
			]
				.map((match) => match[1] ?? "")
				.filter((specifier) => !/^(?:node:|\.\.?\/)/.test(specifier))
				.map((specifier) => `${file}: ${specifier}`),
		);
		expect(bare).toEqual([]);
	});
});

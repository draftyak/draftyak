import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

it("leaves out of every built file what makes test routes", () => {
	const dist = path.resolve(import.meta.dirname, "../../../dist");
	const built = readdirSync(dist, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".mjs"))
		.map((file) => readFileSync(path.join(dist, file), "utf8"))
		.join("\n");
	expect(built).toContain("function liveTestRoutes(");
	expect(built).not.toContain("createTestRoutes");
	expect(built).not.toContain("Invalid test routes");
});

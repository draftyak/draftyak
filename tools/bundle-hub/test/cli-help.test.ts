import { afterEach, expect, it, vi } from "vitest";
import { main } from "../src/cli.ts";

vi.mock("../src/bundle.ts", () => {
	throw new Error("Staging dependencies must stay unloaded");
});
vi.mock("../src/inventory.ts", () => {
	throw new Error("Inventory dependencies must stay unloaded");
});

afterEach(() => vi.restoreAllMocks());

it.each([["--help"], ["-h"], ["--", "--help"]])(
	"prints help for %j before staging setup",
	async (...argv) => {
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await main(argv)).toBe(0);
		expect(stdout).toHaveBeenCalledExactlyOnceWith(
			"usage: bundle-hub --spec <reviewed-input.json> --out <new-directory>",
		);
		expect(stderr).not.toHaveBeenCalled();
	},
);

it("reports missing staging options before loading staging dependencies", async () => {
	const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await main([])).toBe(1);
	expect(stdout).not.toHaveBeenCalled();
	expect(stderr).toHaveBeenCalledExactlyOnceWith("bundle-hub: --spec and --out are required");
});

import { createServer } from "node:net";
import { expect, it, vi } from "vitest";
import { freePorts } from "../ports.ts";

vi.mock("node:net", () => ({
	createServer: vi.fn(() => {
		throw new Error("unexpected listener allocation");
	}),
}));

it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
	"rejects invalid port count %s before creating a listener",
	async (count) => {
		await expect(freePorts(count)).rejects.toThrow(new RangeError(`bad port count: ${count}`));
		expect(createServer).not.toHaveBeenCalled();
	},
);

it("returns an empty list for zero ports without creating a listener", async () => {
	await expect(freePorts(0)).resolves.toEqual([]);
	expect(createServer).not.toHaveBeenCalled();
});

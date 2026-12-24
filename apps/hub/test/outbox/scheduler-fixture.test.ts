import { expect, it } from "vitest";
import { ulidFor } from "./scheduler-fixture.ts";

it("keeps the lowest and highest usable scheduler fixture IDs distinct", () => {
	expect(ulidFor(0)).toBe("01JAZ3W3B6Q8M2V0G5T9000000");
	expect(ulidFor(32 ** 6 - 1)).toBe("01JAZ3W3B6Q8M2V0G5T9ZZZZZZ");
});

it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 32 ** 6])(
	"refuses a scheduler fixture index of %s",
	(index) => {
		expect(() => ulidFor(index)).toThrow(RangeError);
	},
);

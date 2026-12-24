import { expect, it } from "vitest";
import { createResumePositions } from "../../src/identity/device-events/resume.ts";

const at = (seq: number, epoch = 1) => ({ epoch, seq });

it("calls only a cursor behind the device's newest one a replay", () => {
	const positions = createResumePositions();
	expect(positions.replayed("a", at(0))).toBe(false);
	positions.advance("a", at(5));
	expect([4, 5, 6].map((seq) => positions.replayed("a", at(seq)))).toEqual([true, false, false]);
	positions.advance("a", at(9));
	expect(positions.replayed("a", at(5))).toBe(true);
});

it("never moves a device back", () => {
	const positions = createResumePositions();
	positions.advance("a", at(5));
	positions.advance("a", at(3));
	expect(positions.replayed("a", at(4))).toBe(true);
});

it("counts each device and each epoch separately", () => {
	const positions = createResumePositions();
	positions.advance("a", at(5));
	expect(positions.replayed("b", at(1))).toBe(false);
	expect(positions.replayed("a", at(1, 2))).toBe(false);
	positions.advance("a", at(1, 2));
	expect(positions.replayed("a", at(0, 2))).toBe(true);
});

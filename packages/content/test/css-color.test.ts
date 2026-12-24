import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type Color,
	colorDifference,
	componentsOf,
	pixelOver,
	readColor,
	type Triple,
} from "../src/css-color.ts";
import { colorScope } from "../src/html.ts";

// What Chromium 156 and WebKit 27.2 paint, over white and, after a comma, over
// black where that differs, with "|" between engines that differ.
const { colors, wide, system } = JSON.parse(
	readFileSync(new URL("./fixtures/html/color-pixels.json", import.meta.url), "utf8"),
) as {
	colors: Record<string, string>;
	wide: Record<string, string>;
	system: Record<string, [light: string, dark: string]>;
};

const read = (value: string, dark = false): Color | undefined =>
	readColor(value, colorScope({ paint: [0, 0, 0], alpha: 1 }, dark));

// How far the reader is from an engine's pixels, in steps of a component.
function distance(value: string, engine: string, dark = false): number {
	const [onWhite = "", onBlack = onWhite] = engine.split(",");
	const color = read(value, dark);
	const steps = [
		["#ffffff", onWhite],
		["#000000", onBlack],
	].flatMap(([beneath, painted]) => {
		const pixel = componentsOf(color && pixelOver(color, beneath));
		const expected = componentsOf(`#${painted}`);
		return [0, 1, 2].map((index) =>
			Math.round(255 * Math.abs((pixel?.[index] ?? 9) - (expected?.[index] ?? 0))),
		);
	});
	return Math.max(...steps);
}

describe("colours that browsers paint", () => {
	it.each(Object.entries(colors))("paints %s as %s", (value, pixels) => {
		for (const engine of pixels.split("|")) expect(distance(value, engine)).toBeLessThanOrEqual(1);
	});
	// The engines round or clip these outside sRGB at different steps.
	it.each(Object.entries(wide))("paints %s as one engine of %s", (value, pixels) => {
		const steps = pixels.split("|").map((engine) => distance(value, engine));
		expect(Math.min(...steps)).toBeLessThanOrEqual(1);
	});
	it.each(Object.entries(system))("paints the system colour %s as %j", (name, [light, dark]) => {
		for (const [pixels, scheme] of [
			[light, false],
			[dark, true],
		] as const)
			if (pixels.includes("|")) expect(typeof read(name, scheme)?.paint).toBe("string");
			else expect(distance(name, pixels, scheme)).toBe(0);
	});
});

// Sharma, Wu and Dalal, "The CIEDE2000 color-difference formula", table 1.
const pairs = `50 2.6772 -79.7751 50 0 -82.7485 2.0425
50 3.1571 -77.2803 50 0 -82.7485 2.8615
50 2.8361 -74.02 50 0 -82.7485 3.4412
50 -1.3802 -84.2814 50 0 -82.7485 1
50 -1.1848 -84.8006 50 0 -82.7485 1
50 -0.9009 -85.5211 50 0 -82.7485 1
50 0 0 50 -1 2 2.3669
50 -1 2 50 0 0 2.3669
50 2.49 -0.001 50 -2.49 0.0009 7.1792
50 2.49 -0.001 50 -2.49 0.001 7.1792
50 2.49 -0.001 50 -2.49 0.0011 7.2195
50 2.49 -0.001 50 -2.49 0.0012 7.2195
50 -0.001 2.49 50 0.0009 -2.49 4.8045
50 -0.001 2.49 50 0.001 -2.49 4.8045
50 -0.001 2.49 50 0.0011 -2.49 4.7461
50 2.5 0 50 0 -2.5 4.3065
50 2.5 0 73 25 -18 27.1492
50 2.5 0 61 -5 29 22.8977
50 2.5 0 56 -27 -3 31.903
50 2.5 0 58 24 15 19.4535
50 2.5 0 50 3.1736 0.5854 1
50 2.5 0 50 3.2972 0 1
50 2.5 0 50 1.8634 0.5757 1
50 2.5 0 50 3.2592 0.335 1
60.2574 -34.0099 36.2677 60.4626 -34.1751 39.4387 1.2644
63.0109 -31.0961 -5.8663 62.8187 -29.7946 -4.0864 1.263
61.2901 3.7196 -5.3901 61.4292 2.248 -4.962 1.8731
35.0831 -44.1164 3.7933 35.0232 -40.0716 1.5901 1.8645
22.7233 20.0904 -46.694 23.0331 14.973 -42.5619 2.0373
36.4612 47.858 18.3852 36.2715 50.5065 21.2231 1.4146
90.8027 -2.0831 1.441 91.1528 -1.6435 0.0447 1.4441
90.9257 -0.5406 -0.9208 88.6381 -0.8985 -0.7239 1.5381
6.7747 -0.2908 -2.4247 5.8714 -0.0985 -2.2286 0.6377
2.0776 0.0795 -1.135 0.9033 -0.0636 -0.5514 0.9082`
	.split("\n")
	.map((line) => line.split(" ").map(Number));

it.each(pairs)("measures the published pair %f %f %f and %f %f %f", (...numbers) => {
	const [l1 = 0, a1 = 0, b1 = 0, l2 = 0, a2 = 0, b2 = 0, difference = 0] = numbers;
	const [first, second]: Triple[] = [
		[l1, a1, b1],
		[l2, a2, b2],
	];
	if (!first || !second) throw new Error("incomplete pair");
	expect(colorDifference(first, second)).toBeCloseTo(difference, 4);
	expect(colorDifference(second, first)).toBeCloseTo(difference, 4);
});

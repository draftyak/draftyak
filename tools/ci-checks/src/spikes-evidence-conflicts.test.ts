import { describe, expect, it } from "vitest";
import { resolveConflicts } from "./spikes-run.ts";

const root = "spikes/kit/evidence";
const ubuntu = "ubuntu-24.04";
const windows = "windows-2025";

function archived(name: string, os: string, sample: string) {
	return { target: `${root}/${name}`, os, bytes: Buffer.from(sample) };
}

describe("spike evidence output paths", () => {
	it("keeps one name when the artifacts contain identical bytes", () => {
		const first = archived("summary.json", ubuntu, "{}");
		const second = archived("summary.json", windows, "{}");
		expect(resolveConflicts([first, second])).toEqual(new Map([[first.target, first.bytes]]));
	});

	it("keeps different artifacts under unambiguous runner suffixes", () => {
		const first = archived("summary.json", ubuntu, '{"count":1}');
		const second = archived("summary.json", windows, '{"count":2}');
		expect(resolveConflicts([first, second])).toEqual(
			new Map([
				[`${root}/summary.${ubuntu}.json`, first.bytes],
				[`${root}/summary.${windows}.json`, second.bytes],
			]),
		);
	});

	it.each([false, true])(
		"rejects a mixed-case runner-suffix collision (reversed: %s)",
		(reversed) => {
			const explicit = archived(`Summary.${windows}.json`, ubuntu, '{"count":1}');
			const first = archived("summary.json", ubuntu, '{"count":2}');
			const second = archived("summary.json", windows, '{"count":3}');
			const input = reversed ? [first, second, explicit] : [explicit, first, second];
			expect(() => resolveConflicts(input)).toThrow(/Evidence files share output path/);
		},
	);

	it("rejects names differing only by case", () => {
		const input = [
			archived("Summary.json", ubuntu, '{"count":1}'),
			archived("summary.json", windows, '{"count":2}'),
		];
		expect(() => resolveConflicts(input)).toThrow(/Evidence files share output path/);
	});

	it.each([false, true])("refuses a runner-suffix collision with reversed=%s", (reversed) => {
		const first = archived("summary.json", ubuntu, '{"count":1}');
		const second = archived("summary.json", windows, '{"count":2}');
		const explicit = archived(`summary.${windows}.json`, ubuntu, '{"count":3}');
		const input = reversed ? [explicit, first, second] : [first, second, explicit];
		expect(() => resolveConflicts(input)).toThrow(
			`Evidence files share output path ${explicit.target}`,
		);
	});
});

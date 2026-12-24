import { snapshotClaimStamp } from "@draftyak/mime";
import { describe, expect, it } from "vitest";
import { createClaimStamp } from "../../src/outbox/claim-stamp.ts";

const NOW = 1_800_000_000_999;

describe("a claim's stamp", () => {
	it("has a Date in whole seconds and three values that say nothing about the message", () => {
		const stamp = createClaimStamp(NOW);
		expect(stamp).toEqual({
			messageId: expect.stringMatching(/^<[0-9a-f]{40}@draftyak\.invalid>$/),
			dateMs: 1_800_000_000_000,
			mimeBoundary: expect.stringMatching(/^[0-9a-f]{48}$/),
			uploadBoundary: expect.stringMatching(/^u_[0-9a-f]{48}$/),
		});
		expect(snapshotClaimStamp(stamp)).toEqual(stamp);
	});

	it("never repeats", () => {
		const stamps = Array.from({ length: 200 }, () => createClaimStamp(NOW)),
			values = stamps.flatMap(({ messageId, mimeBoundary, uploadBoundary }) => [
				messageId,
				mimeBoundary,
				uploadBoundary,
			]);
		expect(new Set(values).size).toBe(600);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, 8.7e15])("refuses the time %s", (nowMs) => {
		expect(() => createClaimStamp(nowMs)).toThrow();
	});
});

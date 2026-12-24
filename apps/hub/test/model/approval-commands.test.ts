import fc from "fast-check";
import { expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { History } from "./approval-commands-model.ts";

requireLoopbackNetworkGuard();
const { CASES, histories, noCounts, play } = await import("./approval-commands-model.ts");

function runCount(value: string | undefined): 12 | 500 | 10_000 {
	if (value === undefined) return 12;
	if (value === "500") return 500;
	if (value === "10000") return 10_000;
	throw new Error("DYTEST invalid approval history run count");
}
const RUNS = runCount(process.env.DRAFTYAK_APPROVAL_MODEL_RUNS),
	// Hashing the PIN leaves the main thread, so four histories at a time save much of the wait.
	// Twelve runs from these seeds reach every case. A changed command needs new seeds for that.
	SEEDS = [301, 313, 314, 315],
	LIMIT_MS = 60_000 + RUNS * 5_000;

const check = (
	run: (history: History) => Promise<void>,
	parameters: fc.Parameters<[History]>,
): Promise<void> =>
	fc.assert(fc.asyncProperty(histories, run), {
		includeErrorInReport: true,
		// Ends a long search for a shorter history before the test's own limit hides the seed.
		interruptAfterTimeLimit: LIMIT_MS,
		markInterruptAsFailure: true,
		...parameters,
	});

it(
	"stores after every step of a random approval history what the rules say",
	async () => {
		const seen = noCounts(),
			results = await Promise.allSettled(
				SEEDS.map((seed) =>
					check((history) => play(history, seen), { seed, numRuns: RUNS / SEEDS.length }),
				),
			);
		for (const result of results) if (result.status === "rejected") throw result.reason;
		expect(CASES.filter((name) => seen[name] === 0)).toEqual([]);
	},
	LIMIT_MS + 30_000,
);

it("fails with seed and path if a replay is expected to count", async () => {
	const failure = await check((history) => play(history, noCounts(), true), {
		seed: 301,
		numRuns: 50,
		endOnFailure: true,
	}).then(
		() => "",
		(error: Error) => error.message,
	);
	expect(failure).toMatch(/seed: 301, path: "\d+/);
	expect(failure).toMatch(/\+ 'CHALLENGE_INVALID'\s+- 'done'/);
}, 120_000);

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
	SEEDS = [55188, 181036, 221189, 244324],
	// 500 runs end by themselves, with a report, before a CI job of 30 minutes is cut off.
	LIMIT_MS = 120_000 + RUNS * 2_400;

/** A failure names its seed, path and replay path. All three together repeat it here. */
const check = (
	run: (history: History) => Promise<void>,
	parameters: fc.Parameters<[History]>,
	replayPath?: string,
): Promise<void> =>
	fc.assert(fc.asyncProperty(histories(replayPath), run), {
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
					check((history) => play(history, seen), { seed, numRuns: RUNS / SEEDS.length }).catch(
						(error: Error) => {
							// At once, because the other seeds can take long and the job may end before them.
							console.error(error.message);
							throw error;
						},
					),
				),
			);
		for (const result of results) if (result.status === "rejected") throw result.reason;
		expect(CASES.filter((name) => seen[name] === 0)).toEqual([]);
	},
	LIMIT_MS + 30_000,
);

it(
	"names what repeats a failure, shown with an oracle that expects a replay to count",
	async () => {
		const seed = 1537,
			wrong = (history: History) => play(history, noCounts(), true),
			failure = (run: typeof wrong, parameters: fc.Parameters<[History]>, replayPath?: string) =>
				check(run, parameters, replayPath).then(
					() => "",
					(error: Error) => error.message,
				),
			history = (message: string) => /Counterexample: .*/.exec(message)?.[0],
			[found] = await Promise.all([
				failure(wrong, { seed, numRuns: 50 }),
				// The test above runs four searches at a time, so another one must not change the replay path.
				failure(() => Promise.reject(new Error("DYTEST")), { seed, numRuns: 1 }),
			]);
		expect(found).toMatch(/\+ 'CHALLENGE_INVALID'\s+- 'done'/);
		const [, path, replayPath] = /path: "([\d:]+)".*replayPath="([^"]+)"/s.exec(found) ?? [],
			again = await failure(wrong, { seed, path, endOnFailure: true }, replayPath);
		expect(again).toMatch(
			/^Property failed after 1 tests\n[\s\S]*\+ 'CHALLENGE_INVALID'\s+- 'done'/,
		);
		expect(history(again)).toBe(history(found));
	},
	LIMIT_MS + 30_000,
);

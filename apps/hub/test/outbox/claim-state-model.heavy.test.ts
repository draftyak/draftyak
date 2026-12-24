import fc from "fast-check";
import { expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { ApprovedItem } from "./claim-fixture.ts";

requireLoopbackNetworkGuard();
const { fixture, closeFixture } = await import("../identity/challenges-fixture.ts");
const { approvalRows, approveEarly, claim, everything, refusal, restart, setWall } = await import(
	"./claim-fixture.ts"
);
const { expireNativeOutboxMissed, resetNativeOutboxProposalsForRestoreInTransaction } =
	await import("../../src/outbox/propose.ts");
const { NativeApprovalRestore, resetNativeApprovalStorageForRestoreInTransaction } = await import(
	"../../src/outbox/restore-approvals.ts"
);
const { claimApprovedSend } = await import("../../src/outbox/verifier.ts");
const { canonicalize } = await import("@draftyak/protocol/jcs");

const RUNS = 12,
	STEPS = 40;
const some = fc.nat({ max: 1_000 }),
	mostly = fc.constantFrom(true, true, true, false);
const steps = fc.array(
	fc.oneof(
		{
			weight: 4,
			arbitrary: fc.record({ do: fc.constant("approve"), kind: fc.constantFrom("now", "at") }),
		},
		{
			weight: 10,
			arbitrary: fc.record({
				do: fc.constant("claim"),
				some,
				due: mostly,
				how: fc.constantFrom(
					"once",
					"once",
					"twice",
					"with a late error",
					"at an old version",
					"with another account",
				),
			}),
		},
		{
			weight: 6,
			arbitrary: fc.record({
				do: fc.constant("wait"),
				some,
				edge: fc.constantFrom("notBefore", "notBefore", "deliverBy"),
				offset: fc.constantFrom(-1, 0, 1),
			}),
		},
		{ weight: 2, arbitrary: fc.record({ do: fc.constant("expire"), some }) },
		{ weight: 2, arbitrary: fc.record({ do: fc.constant("device"), may: mostly }) },
		{ weight: 2, arbitrary: fc.record({ do: fc.constant("account"), some, full: mostly }) },
		{ weight: 2, arbitrary: fc.record({ do: fc.constant("restart") }) },
		{ weight: 1, arbitrary: fc.record({ do: fc.constant("restore") }) },
	),
	{ minLength: STEPS, maxLength: STEPS },
);
type Step = typeof steps extends fc.Arbitrary<(infer T)[]> ? T : never;
/** What the test itself knows about an item, without asking the code under test. */
interface Known {
	readonly item: ApprovedItem;
	state: "approved" | "claimed" | "lost";
	claimedAt: number | null;
	accountFull: boolean;
	generation: number;
}

class World {
	readonly #f: Fixture;
	readonly #known: Known[] = [];
	readonly #claims: { at: number; refs: string }[] = [];
	readonly #seen: Record<string, number>;
	#services: ReturnType<typeof restart>;
	#deviceMay = true;
	constructor(f: Fixture, seen: Record<string, number>) {
		this.#f = f;
		this.#services = f;
		this.#seen = seen;
	}
	async take(step: Step): Promise<void> {
		const f = this.#f;
		if (step.do === "approve") {
			if (!this.#deviceMay) return;
			const item = await approveEarly(f, step.kind, {}, this.#services.challenges);
			this.#known.push({
				item,
				state: "approved",
				claimedAt: null,
				accountFull: true,
				generation: item.input.accountGeneration,
			});
		} else if (step.do === "restart") this.#services = restart(f);
		else if (step.do === "device") {
			this.#deviceMay = step.may;
			f.native.store.write((tx) =>
				tx.run("UPDATE main.devices SET capabilities=?", [step.may ? 31 : 3]),
			);
		} else if (step.do === "restore") {
			const restore = new NativeApprovalRestore(
				f.native.store,
				f.native.audit,
				f.native.key,
				f.clock,
			);
			f.native.store.write((tx) => {
				resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx);
				resetNativeApprovalStorageForRestoreInTransaction(restore, tx);
			});
			for (const known of this.#known) if (known.state === "approved") known.state = "lost";
		} else {
			const known = this.#known[step.some % this.#known.length];
			if (known) this.#use(known, step);
		}
	}
	#use(known: Known, step: Extract<Step, { some: number }>): void {
		const f = this.#f,
			{ item } = known;
		if (step.do === "wait") setWall(f, Math.max(f.time.wall, item[step.edge] + step.offset));
		else if (step.do === "account") {
			known.accountFull = step.full;
			known.generation++;
			f.replaceAccount(item.binding.accountId, (value) => ({
				...value,
				mode: step.full ? "full" : "read_only",
			}));
		} else if (step.do === "expire") {
			const missed = known.state === "approved" && f.time.wall > item.deliverBy;
			expect(expireNativeOutboxMissed(f.target, item.id)).toBe(missed);
			if (missed) known.state = "lost";
		} else {
			if (step.due) setWall(f, Math.max(f.time.wall, item.notBefore));
			this.#claim(known, step.how);
		}
	}
	#claim(known: Known, how: Extract<Step, { how: string }>["how"]): void {
		const f = this.#f,
			{ item } = known,
			{ verifier } = this.#services,
			at = f.time.wall,
			input = { ...item.input, accountGeneration: known.generation };
		if (how === "at an old version") input.version = item.pendingVersion;
		if (how === "with another account") input.accountGeneration++;
		if (
			known.state !== "approved" ||
			!this.#deviceMay ||
			!known.accountFull ||
			at < item.notBefore ||
			at > item.deliverBy ||
			input.version !== item.input.version ||
			input.accountGeneration !== known.generation
		) {
			expect(refusal(f, input, verifier)).toBe("STALE");
			this.#count(known.state === "claimed" ? "again" : "refused");
			return;
		}
		if (how === "once") {
			expect(claim(f, input, verifier).claimedAt).toBe(at);
			known.state = "claimed";
			known.claimedAt = at;
			this.#claims.push({ at, refs: canonicalize({ outbox: item.id }) });
			this.#count("claimed");
			return;
		}
		const before = everything(f);
		expect(() =>
			f.target.write((tx, scope) => {
				claimApprovedSend(verifier, tx, scope, input);
				if (how !== "twice") throw new Error("DYTEST late error");
				try {
					claimApprovedSend(verifier, tx, scope, input);
				} catch {
					/* The caller goes on as if nothing had happened. */
				}
			}),
		).toThrow();
		expect(everything(f)).toEqual(before);
		this.#count("undone");
	}
	#count(what: string): void {
		this.#seen[what] = (this.#seen[what] ?? 0) + 1;
	}
	/** One claim per item at most, and exactly the approvals of the claimed items are used. */
	check(): void {
		const f = this.#f;
		expect(
			f.native.store.read((db) =>
				db.all("SELECT at,refs FROM main.audit_events WHERE action='outbox.claimed' ORDER BY seq"),
			),
		).toEqual(this.#claims);
		for (const { item, claimedAt } of this.#known)
			expect(approvalRows(f, item.id).map(({ id, consumed_at }) => ({ id, consumed_at }))).toEqual(
				item.approvals.map((id) => ({ id, consumed_at: claimedAt })),
			);
	}
}

it("claims every item at most once, whatever happens in between", async () => {
	const seen: Record<string, number> = {};
	await fc.assert(
		fc.asyncProperty(steps, async (plan) => {
			const f = await fixture();
			try {
				// From a full minute, so that every run of this test sees the same windows.
				setWall(f, Math.ceil(f.time.wall / 60_000) * 60_000);
				const world = new World(f, seen);
				for (const step of plan) {
					await world.take(step);
					world.check();
				}
				f.native.store.read((db) => f.native.audit.verify(db));
			} finally {
				await closeFixture(f);
			}
		}),
		{ numRuns: RUNS, seed: 0x5e1ec9, endOnFailure: true },
	);
	for (const what of ["claimed", "again", "undone", "refused"])
		expect(seen[what], what).toBeGreaterThan(RUNS / 2);
});

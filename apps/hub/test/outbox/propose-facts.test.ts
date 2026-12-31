import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeProposalFacts } from "../../src/outbox/propose.ts";
import type { SendTargetScope } from "../../src/outbox/verifier-types.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, envelope, fixture, issue, native, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const { approve, claim, refusal, resignApproval, resignLock, restart, rewrite } = await import(
	"./claim-fixture.ts"
);
const { readNativeOutboxTarget } = await import("../../src/outbox/propose.ts");
const { claimApprovedSend } = await import("../../src/outbox/verifier.ts");
const { contentHash } = await import("@draftyak/protocol/snapshot");

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Fields = Record<string, unknown>;
const REVIEWED = "DYTEST native footer";
const OTHER = "DYTEST other footer";
/** Those that a message has only if it answers another one. */
const OPTIONAL: Record<string, Fields> = {
	email: { threadId: "DYTEST-thread", inReplyTo: "<dytest@example.org>" },
	chat: { threadTs: "1700000000.000100" },
};

let f: Fixture;
/** What the hub knows now, if that is something else than at the proposal. */
let today: Fields | undefined;
/** How often the hub has asked for the facts, and how many answers still are those of the proposal. */
let asked = 0;
let unchanged = 0;
beforeEach(async () => {
	today = undefined;
	unchanged = 0;
	const base = await fixture();
	const { providers } = base;
	if (!providers) throw new Error("DYTEST native DATA providers required");
	const services = restart(base, {
		...providers,
		facts: (...args) =>
			today && ++asked > unchanged
				? (today as unknown as NativeProposalFacts)
				: providers.facts(...args),
	});
	f = { ...base, ...services };
});
afterEach(() => closeFixture(f));

function another(value: unknown): unknown {
	if (typeof value === "string") return `${value}x`;
	if (typeof value === "boolean") return !value;
	if (Array.isArray(value)) return [...value, "<dytest@example.org>"];
	return Number(value) + 1;
}
/** The facts with another value for each single field, by the name of that field. */
function changes(facts: Fields): [name: string, changed: Fields][] {
	return Object.entries(facts).flatMap(([name, value]): [string, Fields][] =>
		typeof value === "object" && value !== null && !Array.isArray(value)
			? [
					...changes(value as Fields),
					...Object.entries(OPTIONAL[name] ?? {}).map(([added, extra]): [string, Fields] => [
						added,
						{ ...value, [added]: extra },
					]),
				].map(([inner, changed]) => [`${name}.${inner}`, { ...facts, [name]: changed }])
			: [[name, { ...facts, [name]: another(value) }]],
	);
}
/** Which fields can differ one at a time, and the codes of the refusals for all the others. */
async function differing(
	facts: Fields,
	attempt: () => unknown,
): Promise<{ readonly passed: string[]; readonly codes: Set<unknown>; readonly tried: string[] }> {
	const passed: string[] = [],
		codes = new Set<unknown>(),
		tried = changes(facts);
	for (const [name, changed] of tried) {
		today = changed;
		try {
			await attempt();
			passed.push(name);
		} catch (error) {
			codes.add((error as { code?: unknown }).code);
		}
		today = undefined;
	}
	return { passed: passed.toSorted(), codes, tried: tried.map(([name]) => name).toSorted() };
}
/** Works in a write that is undone in any case, and hands on why the work itself was refused. */
function undone(work: (tx: SqlTransaction, scope: SendTargetScope) => unknown): void {
	let failure: unknown;
	expect(() =>
		f.target.write((tx, scope) => {
			try {
				work(tx, scope);
			} catch (error) {
				failure = error;
			}
			throw new Error("DYTEST undo");
		}),
	).toThrow();
	if (failure) throw failure;
}
function factsOf({ binding, current }: ReturnType<Fixture["candidate"]>): Fields {
	const facts = f.target.write((tx) => f.providers?.facts(tx, binding, current));
	if (!facts) throw new Error("DYTEST facts missing");
	return { ...facts };
}
const read = (id: string): void => undone((tx) => readNativeOutboxTarget(f.target, tx, id));
const accept = (challenge: ReturnType<typeof issue>, changed?: Fields) =>
	f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge, native.PIN, changed));
const stateOf = (id: string) => f.target.write((tx) => f.target.get(tx, id)?.state);

describe.each(["email", "chat"] as const)("today's facts about a message (%s)", (channel) => {
	const FIELDS = [
		"accountId",
		"conversationId",
		"dataClass",
		"footer",
		"inboundWatermark",
		"kind",
		...(channel === "email"
			? ["email.from", "email.references", "email.threadId", "email.inReplyTo"]
			: [
					"chat.channelId",
					"chat.channelName",
					"chat.channelType",
					"chat.external",
					"chat.shared",
					"chat.memberCount",
					"chat.broadcast",
					"chat.threadTs",
				]),
	].toSorted();

	it("are all in a new proposal, the footer included", async () => {
		const p = f.candidate({ channel }),
			propose = () =>
				undone((_tx, scope) => f.target.proposeInTransaction(scope, f.device.peer, p.input)),
			{ passed, codes, tried } = await differing(factsOf(p), propose);
		expect(tried).toEqual(FIELDS);
		// A chat has a newest message already, which isn't in the snapshot. A new mail has none.
		expect(passed).toEqual(channel === "chat" ? ["inboundWatermark"] : []);
		expect(codes).toEqual(
			new Set(["POLICY_DENIED", ...(channel === "email" ? ["PROPOSAL_STALE"] : [])]),
		);
		propose();
	});

	it("still have to be those of a waiting message, apart from the footer", async () => {
		const p = proposal(f, { channel }),
			{ passed, codes, tried } = await differing(factsOf(p), () => read(p.id));
		expect(tried).toEqual(FIELDS);
		expect(passed).toEqual(["footer", "inboundWatermark"]);
		expect(codes).toEqual(new Set(["POLICY_DENIED"]));
		expect((await differing(factsOf(p), () => issue(f, p.id))).passed).toEqual(passed);
	});

	it("still have to be those of a message at its approval, apart from the footer", {
		timeout: 120_000,
	}, async () => {
		let p = proposal(f, { channel });
		const names = changes(factsOf(p)).map(([name]) => name),
			approved: string[] = [];
		/** Approves the message while one of its facts changes, but only from this answer on. */
		const approveWith = async (name: string, answers: number): Promise<unknown> => {
			const challenge = issue(f, p.id);
			today = changes(factsOf(p)).find(([each]) => each === name)?.[1] ?? factsOf(p);
			asked = 0;
			unchanged = answers;
			const [result] = await Promise.allSettled([accept(challenge)]);
			today = undefined;
			return result?.status === "rejected" ? result.reason : undefined;
		};
		expect(await approveWith("nothing", 0)).toBeUndefined();
		// The approval itself compares last, after all that came before it has seen the same facts.
		const last = asked - 1;
		expect(last).toBeGreaterThan(0);
		for (const name of names) {
			p = stateOf(p.id) === "APPROVED" ? proposal(f, { channel }) : p;
			const refusal = await approveWith(name, last);
			if (refusal === undefined) approved.push(name);
			else expect(refusal, name).toMatchObject({ code: "STALE" });
			expect(stateOf(p.id), name).toBe(refusal === undefined ? "APPROVED" : "PENDING_APPROVAL");
			expect(asked, name).toBe(last + 1);
		}
		expect(approved.toSorted()).toEqual(["footer", "inboundWatermark"]);
	});

	it("still have to be those of an approved message at its claim, apart from the footer", async () => {
		const p = f.candidate({ channel }),
			item = await approve(f, "now", { channel }, f.challenges, () => ({
				...p,
				record: f.target.propose(f.device.peer, p.input),
			})),
			{ passed, codes, tried } = await differing(factsOf(p), () =>
				undone((tx, scope) => claimApprovedSend(f.verifier, tx, scope, item.input)),
			);
		expect(tried).toEqual(FIELDS);
		expect(passed).toEqual(["footer", "inboundWatermark"]);
		expect(codes).toEqual(new Set(["STALE"]));
		expect(claim(f, item.input, f.verifier).item.snapshot.body.footer).toBe(REVIEWED);
	});

	it("are unknown without a text for the footer, which refuses every message", async () => {
		const [fresh, waiting] = [f.candidate({ channel }), proposal(f, { channel })],
			item = await approve(f, "now", { channel });
		for (const footer of [undefined, null, 7, [REVIEWED]])
			for (const [name, id, attempt] of [
				["proposal", fresh, () => f.target.propose(f.device.peer, fresh.input)],
				["review", waiting, () => read(waiting.id)],
			] as const) {
				today = { ...factsOf(id), footer };
				expect(attempt, `${name} ${footer}`).toThrow(
					expect.objectContaining({ name: "ProposalError" }),
				);
				today = undefined;
			}
		const facts = f.target.write((tx) => f.providers?.facts(tx, item.binding, fresh.current));
		today = { ...facts, footer: null };
		expect(refusal(f, item.input, f.verifier)).toBe("STALE");
		today = undefined;
		claim(f, item.input, f.verifier);
	});
});

describe.each(["email", "chat"] as const)("the footer of a proposed message (%s)", (channel) => {
	/** The hub's own footer is the reviewed one, or the one that the changed record has. */
	const TODAY = [REVIEWED, OTHER];
	const put = (footer: string) => (stored: { readonly snapshot: { readonly body: object } }) => {
		Object.assign(stored.snapshot.body, { footer });
	};
	const putLock = (footer: string) => (snapshot: Fields) => {
		snapshot.body = { ...(snapshot.body as object), footer };
	};

	it("is the one that locked its draft, or nobody can review or approve it", async () => {
		const { id } = proposal(f, { channel });
		for (const [name, change] of Object.entries({
			"the message": (footer: string) => rewrite(f, id, put(footer)),
			"the lock": (footer: string) => resignLock(f, id, putLock(footer)),
		}))
			for (const footer of TODAY) {
				const label = `${name} changed, today's is ${footer}`,
					challenge = issue(f, id);
				change(OTHER);
				f.footerPolicy.footer = footer;
				expect(() => f.verifier.review(f.device.peer, id), label).toThrow(
					expect.objectContaining({ code: "STALE" }),
				);
				expect(() => issue(f, id), label).toThrow(expect.objectContaining({ code: "STALE" }));
				await expect(accept(challenge), label).rejects.toMatchObject({ code: "STALE" });
				change(REVIEWED);
				f.footerPolicy.footer = REVIEWED;
				expect(stateOf(id), label).toBe("PENDING_APPROVAL");
			}
		await accept(issue(f, id));
		expect(stateOf(id)).toBe("APPROVED");
	});

	it("is the one that the owner's device has signed", async () => {
		const { id, input } = proposal(f, { channel }),
			{ snapshot } = input,
			other = contentHash({ ...snapshot, body: { ...snapshot.body, footer: OTHER } });
		for (const footer of TODAY) {
			f.footerPolicy.footer = footer;
			await expect(accept(issue(f, id), { contentHash: other }), footer).rejects.toMatchObject({
				code: "CHALLENGE_INVALID",
			});
			expect(stateOf(id)).toBe("PENDING_APPROVAL");
		}
	});

	it("is the approved one at the claim, whatever its record and its approval say", async () => {
		const item = await approve(f, "now", { channel }),
			[approval] = item.approvals,
			hashOf = () => f.target.write((tx) => f.target.get(tx, item.id)?.contentHash) ?? "",
			reviewed = hashOf();
		for (const footer of TODAY) {
			f.footerPolicy.footer = footer;
			rewrite(f, item.id, put(OTHER));
			expect(refusal(f, item.input, f.verifier), `record, ${footer}`).toBe("STALE");
			resignApproval(f, String(approval), { content_hash: hashOf() });
			expect(refusal(f, item.input, f.verifier), `both, ${footer}`).toBe("STALE");
			rewrite(f, item.id, put(REVIEWED));
			expect(refusal(f, item.input, f.verifier), `approval, ${footer}`).toBe("STALE");
			resignApproval(f, String(approval), { content_hash: reviewed });
			resignLock(f, item.id, putLock(OTHER));
			expect(refusal(f, item.input, f.verifier), `lock, ${footer}`).toBe("STALE");
			resignLock(f, item.id, putLock(REVIEWED));
		}
		expect(claim(f, item.input, f.verifier).item).toMatchObject({
			contentHash: reviewed,
			snapshot: { body: { footer: REVIEWED } },
		});
	});
});

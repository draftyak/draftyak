import { afterEach, describe, expect, it } from "vitest";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { Candidate } from "../outbox/propose-fixture.ts";

requireLoopbackNetworkGuard();
const { closeFixture, counts, envelope, fixture, issue, native } = await import(
	"../identity/challenges-fixture.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");

const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});

function suggest(f: Fixture, draft: Candidate, body: string): NativeRevision {
	return f.native.store.write((tx) =>
		f.revisions.appendModelBodyInTransaction(tx, {
			...draft.binding,
			expectedRev: draft.current.revision.rev,
			author: { kind: "ai", id: newId(f.time.wall) },
			body,
			flags: [],
		}),
	);
}
function askToSend(f: Fixture, draft: Candidate, { revision, authors }: NativeRevision) {
	return f.target.propose(f.device.peer, {
		...draft.input,
		expectedRev: revision.rev,
		snapshot: {
			...draft.input.snapshot,
			body: { ...draft.input.snapshot.body, text: revision.content.body },
			source: { draft: revision.draftId, rev: revision.rev, authors },
		},
	});
}
async function approve(f: Fixture, id: string, pin: string = native.PIN): Promise<void> {
	const challenge = issue(f, id);
	await f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge, pin));
}
const stored = (f: Fixture, id: string) => f.target.write((tx) => f.target.get(tx, id));
const rows = (f: Fixture, table: "outbox" | "native_draft_locks") =>
	f.native.store.read((db) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n);

describe("AI suggestions", () => {
	it("change only the text of an open draft and create no send request, lock or approval", async () => {
		const f = await setup();
		const draft = f.candidate();
		const earlier = native.auditActions(f.native).length;

		const suggestion = suggest(f, draft, "DYTEST suggested reply");

		expect(suggestion).toMatchObject({
			draft: { state: "open" },
			revision: { rev: 2, author: { kind: "ai" } },
			lockId: null,
		});
		expect(suggestion.revision.content).toEqual({
			...draft.current.revision.content,
			body: "DYTEST suggested reply",
		});
		expect(native.auditActions(f.native).slice(earlier)).toEqual(["draft.appended"]);
		expect([rows(f, "outbox"), rows(f, "native_draft_locks")]).toEqual([0, 0]);
		expect(counts(f)).toEqual({ challenges: 0, approvals: 0, failures: 0 });
	});

	it("void a send request that the owner prepared for the earlier text", async () => {
		const f = await setup();
		const draft = f.candidate();
		suggest(f, draft, "DYTEST suggested reply");

		expect(() => f.target.propose(f.device.peer, draft.input)).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
		expect(rows(f, "outbox")).toBe(0);
	});

	it("get no send window until the owner approves that exact text with their PIN", async () => {
		const f = await setup();
		const draft = f.candidate();
		const request = askToSend(f, draft, suggest(f, draft, "DYTEST suggested reply"));
		const waiting = {
			state: "PENDING_APPROVAL",
			snapshot: { body: { text: "DYTEST suggested reply" } },
			contentHash: request.contentHash,
			notBefore: null,
			deliverBy: null,
		};
		expect(stored(f, request.id)).toMatchObject(waiting);

		await expect(approve(f, request.id, "000000")).rejects.toMatchObject({ code: "PIN_REFUSED" });
		expect(stored(f, request.id)).toMatchObject(waiting);
		expect(counts(f).approvals).toBe(0);

		await approve(f, request.id);
		expect(stored(f, request.id)).toMatchObject({
			state: "APPROVED",
			contentHash: request.contentHash,
			notBefore: expect.any(Number),
			deliverBy: expect.any(Number),
		});
	});

	it("can't replace the text of a message that is waiting for approval or approved", async () => {
		const f = await setup();
		const message = f.proposal();
		for (const state of ["PENDING_APPROVAL", "APPROVED"]) {
			if (state === "APPROVED") await approve(f, message.id);
			const reviewed = stored(f, message.id);
			expect(reviewed?.state).toBe(state);

			expect(() => suggest(f, message, "DYTEST replacement")).toThrow("Draft revision unavailable");

			expect(stored(f, message.id)).toEqual(reviewed);
			expect(f.revisions.current(message.binding).revision).toEqual(message.current.revision);
		}
	});
});

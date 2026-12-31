import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DraftAttachment } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import {
	ConversationDrafts,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	DraftRevisionPage,
	DraftSaveResult,
} from "@draftyak/protocol/inbox-api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { EmailContent } from "../drafts/mailbox-fixture.ts";
import type { Answer, DraftApi } from "./draft-api-fixture.ts";

// The hub registers these tables together with its mail and chat storage.
vi.mock("../../src/kernel/namespaces.ts", async (original) => {
	const [module, replies, mail, chat] = await Promise.all([
		original<typeof import("../../src/kernel/namespaces.ts")>(),
		import("../../src/drafts/reply-source.ts"),
		import("../../src/sync/apply.ts"),
		import("../../src/sync/chat-store.ts"),
	]);
	const HUB_NAMESPACES = Object.freeze({
		...module.HUB_NAMESPACES,
		content: mail.CONTENT_MIGRATIONS,
		chatcontent: chat.CHAT_CONTENT_MIGRATIONS,
		replysources: replies.REPLY_SOURCE_MIGRATIONS,
	});
	return { ...module, HUB_NAMESPACES };
});
const [
	{ operateNativeOutbox },
	{ revokePinScope },
	{ computeDraftFlags },
	{ newId },
	{ nativeOutboxContext },
	{ NativeOutboxProposals },
	{ idOf, PIN },
	{ bindingOf, chatContent, emailContent },
	{ corruptRevisionStorage },
	{ closeNativeApis, seedAccounts },
	{ openDraftApi },
] = await Promise.all([
	import("../../src/api/device/outbox-context.ts"),
	import("../../src/authz/scopes.ts"),
	import("../../src/drafts/draft-flags.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/outbox/propose.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../drafts/revision-corruption.ts"),
	import("./native-api-fixture.ts"),
	import("./draft-api-fixture.ts"),
]);

const opened = new Set<DraftApi>();
async function open(content = true): Promise<DraftApi> {
	const made = await openDraftApi(content);
	opened.add(made);
	return made;
}
let api: DraftApi;
beforeAll(async () => {
	api = await open();
}, 120_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
	for (const made of opened) made.close();
	await closeNativeApis();
}, 60_000);

type Saved = Pick<NativeRevision, "draft" | "revision">;
const at = ({ draft }: Saved, rest = ""): string => `/api/v1/drafts/${draft.id}${rest}`;
const shown = ({ draft, revision }: Saved): CurrentDraft => ({ draft, revision });
const error = (status: number, code: string): object => ({ status, value: { code } });
const INVALID = error(400, "INVALID_REQUEST");
const FORBIDDEN = error(403, "FORBIDDEN");
const NOT_FOUND = error(404, "NOT_FOUND");
const UNAVAILABLE = error(503, "UNAVAILABLE");
const saved = (answer: Answer, outcome: DraftSaveResult["outcome"] = "saved"): CurrentDraft => {
	expect(answer.status).toBe(200);
	const result = DraftSaveResult.parse(answer.value);
	expect(result.outcome).toBe(outcome);
	return result.current;
};
/** Runs a request that has to leave every table as it is. */
function unchanged(request: () => Answer, on = api): Answer {
	const before = on.tables();
	const answer = request();
	expect(on.tables()).toEqual(before);
	return answer;
}
async function refusal(work: () => unknown): Promise<unknown> {
	try {
		await work();
	} catch (reason) {
		return reason;
	}
	return "accepted";
}
const mail = (body: string, more: Partial<EmailContent> = {}): EmailContent =>
	emailContent({ body, ...more });
const codes = (flags: readonly Flag[]): readonly string[] => flags.map(({ code }) => code);
const stored = ({ draft }: Saved, on = api): NativeRevision =>
	on.box.revisions.current({
		draftId: draft.id,
		accountId: draft.accountId,
		conversationId: draft.conversationId,
		channel: "email",
	});
const append = NativeOutboxProposals.prototype.appendRevisionInTransaction;
/** One operation on the routes' own context, with a save to run at a chosen point of it. */
function operate(
	on: DraftApi,
	right: "read" | "draft",
	current: NativeRevision,
	work: (save: () => void, tx: SqlTransaction) => void,
): void {
	operateNativeOutbox(
		nativeOutboxContext(on.f.session),
		on.client.peer,
		right,
		(proposals, tx, grant, scope) =>
			work(() => {
				append.call(proposals, scope, on.client.peer, {
					...bindingOf(current),
					expectedRev: 1,
					content: mail("DYTEST too late"),
					flags: [],
					author: { kind: "owner", id: grant.userId },
				});
			}, tx),
	);
}

describe("reading drafts", () => {
	it("lists a conversation's latest drafts, newest first", () => {
		const { store } = api.f.session;
		const conversationId = newId();
		const now = Date.now();
		const make = (accountId: string, draftId: string, conversation = conversationId) =>
			store.write((tx) =>
				api.box.revisions.createInTransaction(tx, {
					draftId,
					accountId,
					conversationId: conversation,
					channel: "email",
					author: { kind: "owner", id: api.user },
					content: mail("DYTEST listed"),
					flags: [],
				}),
			);
		// The ids alone would give the opposite order.
		const made = Array.from({ length: 22 }, (_, index) => {
			vi.spyOn(Date, "now").mockReturnValue(now + index);
			return make(api.box.account.id, newId(now - index)).draft;
		});
		vi.restoreAllMocks();
		const [foreign] = seedAccounts(api.f, 1, newId()) as [string];
		make(foreign, newId());
		make(api.box.account.id, newId(), newId());
		const answer = unchanged(() => api.get(`/api/v1/drafts?conversationId=${conversationId}`));
		expect(answer.status).toBe(200);
		expect(ConversationDrafts.parse(answer.value)).toEqual({
			conversationId,
			drafts: made.reverse().slice(0, 20),
		});
		const unknown = newId();
		expect(api.get(`/api/v1/drafts?conversationId=${unknown}`)).toMatchObject({
			status: 200,
			value: { conversationId: unknown, drafts: [] },
		});
	});
	it("keeps open drafts in the list, however many newer ones ended", () => {
		const conversationId = newId();
		const now = Date.now();
		const made = Array.from({ length: 23 }, (_, index) => {
			vi.spyOn(Date, "now").mockReturnValue(now + index);
			return api.box.create(mail("DYTEST listed"), { conversationId }).draft.id;
		});
		vi.restoreAllMocks();
		const open = new Set([made[0], made[9]]);
		const ended = made.filter((id) => !open.has(id));
		for (const [index, id] of ended.entries()) api.setState(id, index % 2 ? "sent" : "discarded");
		const kept = new Set([...open, ...ended.slice(-18)]);
		const answer = unchanged(() => api.get(`/api/v1/drafts?conversationId=${conversationId}`));
		const { drafts } = ConversationDrafts.parse(answer.value);
		expect(drafts.map(({ id }) => id)).toEqual(made.filter((id) => kept.has(id)).reverse());
		expect(drafts.filter(({ state }) => state === "open")).toHaveLength(2);
	});
	it("shows the current revision and pages all of them", () => {
		let current = api.box.create(mail("DYTEST 1"));
		for (let rev = 2; rev <= 34; rev++) current = api.box.append(current, mail(`DYTEST ${rev}`));
		expect(unchanged(() => api.get(at(current)))).toMatchObject({
			status: 200,
			value: shown(current),
		});
		const page = (query = "") => {
			const answer = unchanged(() => api.get(at(current, `/revisions${query}`)));
			expect(answer.status).toBe(200);
			const { draftId, revisions, nextAfterRev } = DraftRevisionPage.parse(answer.value);
			expect(draftId).toBe(current.draft.id);
			return { bodies: revisions.map(({ content }) => content.body), nextAfterRev };
		};
		const bodies = Array.from({ length: 34 }, (_, index) => `DYTEST ${index + 1}`);
		expect(page()).toEqual({ bodies: bodies.slice(0, 32), nextAfterRev: 32 });
		expect(page("?afterRev=32")).toEqual({ bodies: bodies.slice(32), nextAfterRev: null });
		expect(page("?afterRev=2")).toEqual({ bodies: bodies.slice(2), nextAfterRev: null });
		expect(page("?afterRev=34")).toEqual({ bodies: [], nextAfterRev: null });
	});
	it("ends a page of long revisions before its limit", () => {
		let current = api.box.create(mail(`1${"€".repeat(99_999)}`));
		for (let rev = 2; rev <= 8; rev++)
			current = api.box.append(current, mail(`${rev}${"€".repeat(99_999)}`));
		const first = api.get(at(current, "/revisions"));
		expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(DRAFT_RESPONSE_BYTES);
		expect(DraftRevisionPage.parse(first.value)).toMatchObject({ nextAfterRev: 7 });
		const rest = DraftRevisionPage.parse(api.get(at(current, "/revisions?afterRev=7")).value);
		expect(rest).toEqual({
			draftId: current.draft.id,
			revisions: [current.revision],
			nextAfterRev: null,
		});
	});
	it("answers alike for an unknown draft and for another owner's", () => {
		const [accountId] = seedAccounts(api.f, 1, newId()) as [string];
		const foreign = api.box.create(emailContent(), { accountId });
		const none = { draft: { ...foreign.draft, id: newId() }, revision: foreign.revision };
		for (const draft of [foreign, none]) {
			expect(unchanged(() => api.get(at(draft)))).toMatchObject(NOT_FOUND);
			expect(unchanged(() => api.get(at(draft, "/revisions")))).toMatchObject(NOT_FOUND);
			expect(unchanged(() => api.save(draft.draft.id, 1, mail("DYTEST other")))).toMatchObject(
				NOT_FOUND,
			);
		}
	});
	it("takes exactly the described paths, parameters and methods", () => {
		const { draft } = api.box.create(emailContent());
		const conversation = newId();
		const list = `?conversationId=${conversation}`;
		for (const target of [
			"",
			"/",
			"?",
			list.toLowerCase(),
			`${list}&conversationId=${conversation}`,
			`${list}&limit=1`,
			`${list}#x`,
			`?conversationId=${conversation}0`,
			`?conversationId=%30${conversation.slice(1)}`,
			`/${draft.id.toLowerCase()}`,
			`/${draft.id}/`,
			`/${draft.id}?conversationId=${conversation}`,
			`/${draft.id}/revisions/`,
			`/${draft.id}/revisions?`,
			`/${draft.id}/revisions?afterRev=`,
			`/${draft.id}/revisions?afterRev=01`,
			`/${draft.id}/revisions?afterRev=-1`,
			`/${draft.id}/revisions?afterRev=1.0`,
			`/${draft.id}/revisions?afterRev=1&afterRev=1`,
			`/${draft.id}/revisions?afterRev=9999999999999999`,
			`/${draft.id}/history`,
		])
			expect([target, api.get(`/api/v1/drafts${target}`)]).toMatchObject([target, INVALID]);
		const body = Buffer.from(
			JSON.stringify({ expectedRev: 1, content: mail("DYTEST another body") }),
		);
		const { client, router } = api;
		for (const [method, target, sent] of [
			["GET", at({ draft } as Saved), body],
			["POST", at({ draft } as Saved), body],
			["POST", at({ draft } as Saved, "/revisions"), undefined],
			["POST", at({ draft } as Saved, "/revisions?afterRev=0"), body],
			["PUT", at({ draft } as Saved, "/revisions"), body],
			["DELETE", at({ draft } as Saved), undefined],
			["post", at({ draft } as Saved, "/revisions"), body],
		] as const)
			expect([method, target, router.dispatch(client.peer, method, target, sent).status]).toEqual([
				method,
				target,
				400,
			]);
		expect(api.get("/api/v1/drafts-export")).toMatchObject(NOT_FOUND);
		expect(api.get(at({ draft } as Saved))).toMatchObject({ status: 200, value: { draft } });
	});
});

describe("saving a draft", () => {
	it("stores the owner's text with the flags that a send check computes", async () => {
		await api.box.receive({ body: "DYTEST order 4711081504" });
		const first = api.box.create(emailContent());
		const { session } = api.f;
		const [{ seq }] = session.store.read((db) =>
			db.all<{ seq: number }>("SELECT max(seq) AS seq FROM main.events"),
		) as [{ seq: number }];
		const content = mail("Order 4711081504, see https://help.example.invalid", {
			to: ["one@example.invalid", "two@example.invalid"],
			cc: ["three@example.invalid"],
			subject: "DYTEST changed",
		});
		const now = saved(api.save(first.draft.id, 1, content));
		expect(now).toMatchObject({
			draft: { ...first.draft, rev: 2, updatedAt: now.revision.createdAt },
			revision: { rev: 2, author: { kind: "owner", id: api.user }, content },
		});
		expect(codes(now.revision.flags)).toEqual([
			"EXTERNAL_LINK",
			"CROSS_THREAD_DATA",
			"NEW_RECIPIENT",
			"NEW_RECIPIENT",
			"NEW_RECIPIENT",
		]);
		const kept = stored(first);
		expect(shown(kept)).toEqual(now);
		expect(session.store.write((tx) => computeDraftFlags(tx, api.box.replies, kept))).toEqual(
			now.revision.flags,
		);
		expect(
			session.store.read((db) =>
				db.all("SELECT user_id,account_id,data_class,kind,ids FROM main.events WHERE seq>?", [seq]),
			),
		).toEqual([
			{
				user_id: api.user,
				account_id: first.draft.accountId,
				data_class: "gmail.content",
				kind: "drafts.changed",
				ids: JSON.stringify([first.draft.id]),
			},
		]);
	});
	it("normalizes the text it stores and refuses the request's own flags and author", () => {
		const { draft } = api.box.create(emailContent());
		const now = saved(api.save(draft.id, 1, mail("Cafe\u0301\r\nnext\rlast")));
		expect(now.revision.content.body).toBe("Caf\u00e9\nnext\nlast");
		const request = { expectedRev: 2, content: mail("DYTEST more") };
		for (const more of [
			{ flags: [] },
			{ author: { kind: "ai", id: newId() } },
			{ draftId: draft.id },
		])
			expect(
				unchanged(() =>
					api.post(
						at({ draft } as Saved, "/revisions"),
						Buffer.from(JSON.stringify({ ...request, ...more })),
					),
				),
			).toMatchObject(INVALID);
	});
	it("answers a repeated save with the revision that it made", () => {
		const { draft } = api.box.create(emailContent());
		const content = mail("DYTEST once");
		const now = saved(api.save(draft.id, 1, content));
		// The same request again, and the same text on the new revision.
		expect(saved(unchanged(() => api.save(draft.id, 1, content)))).toEqual(now);
		expect(saved(unchanged(() => api.save(draft.id, 2, content)))).toEqual(now);
		expect(now.draft.rev).toBe(2);
	});
	it("keeps the first of two saves on the same revision", () => {
		const { draft } = api.box.create(emailContent());
		const now = saved(api.save(draft.id, 1, mail("DYTEST first window")));
		const second = unchanged(() => api.save(draft.id, 1, mail("DYTEST second window")));
		expect(saved(second, "conflict")).toEqual(now);
		for (const expectedRev of [3, Number.MAX_SAFE_INTEGER])
			expect(
				saved(
					unchanged(() => api.save(draft.id, expectedRev, now.revision.content)),
					"conflict",
				),
			).toEqual(now);
	});
	it("doesn't take another author's revision for the owner's own save", () => {
		const first = api.box.create(emailContent());
		const now = api.box.append(first, mail("DYTEST written by the model"), {
			author: { kind: "ai", id: newId() },
		});
		const { content } = now.revision;
		expect(
			saved(
				unchanged(() => api.save(first.draft.id, 1, content)),
				"conflict",
			),
		).toEqual(shown(now));
	});
	it("keeps the flags of what an MCP client brought in until the owner takes it out", async () => {
		const to = ["added@example.invalid"];
		const { draft } = api.box.create(mail("DYTEST by a client", { to }), {
			author: { kind: "agent", id: newId() },
		});
		const edited = saved(api.save(draft.id, 1, mail("DYTEST by the owner", { to })));
		expect(codes(edited.revision.flags)).toEqual([
			"NEW_RECIPIENT",
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT",
		]);
		const without = saved(api.save(draft.id, 2, mail("DYTEST by the owner")));
		expect(codes(without.revision.flags)).toEqual(["NEW_RECIPIENT", "AGENT_AUTHORED"]);
		expect((await api.approve(api.propose(without).id)).state).toBe("APPROVED");
	});
	it("withdraws a pending proposal and leaves an approved one alone", async () => {
		const { draft } = api.box.create(emailContent());
		const content = mail("DYTEST to be sent");
		const proposed = api.propose(saved(api.save(draft.id, 1, content)));
		expect(proposed.state).toBe("PENDING_APPROVAL");
		// The same text keeps the proposal.
		saved(unchanged(() => api.save(draft.id, 2, content)));
		const edited = saved(api.save(draft.id, 2, mail("DYTEST edited")));
		expect(edited.draft.rev).toBe(3);
		expect(api.stored(proposed.id).state).toBe("SUPERSEDED");
		await expect(api.approve(proposed.id)).rejects.toThrow();
		const approved = await api.approve(api.propose(edited).id);
		expect(approved.state).toBe("APPROVED");
		const held = shown(stored(edited));
		expect(held.revision).toEqual(edited.revision);
		for (const next of [mail("DYTEST too late"), edited.revision.content]) {
			const answer = unchanged(() => api.save(draft.id, 3, next));
			expect(saved(answer, "locked")).toEqual(held);
		}
		// An old revision comes first: the owner has to see the current text in any case.
		const old = unchanged(() => api.save(draft.id, 1, mail("DYTEST too late")));
		expect(saved(old, "conflict")).toEqual(held);
		expect(api.stored(approved.id)).toEqual(approved);
	});
	it("refuses another channel, new files and text that it can't store", () => {
		const file = (name: string): DraftAttachment => ({
			blobId: newId(),
			filename: name,
			contentType: "text/plain",
			size: 3,
			sha256: "0".repeat(64),
		});
		const [one, two] = [file("one.txt"), file("two.txt")];
		const { draft } = api.box.create(emailContent({ attachments: [one, two] }));
		const revisions = at({ draft } as Saved, "/revisions");
		for (const [reason, content] of Object.entries({
			channel: chatContent(),
			"new file": emailContent({ attachments: [one, file("three.txt")] }),
			"renamed file": emailContent({ attachments: [{ ...one, filename: "other.txt" }] }),
			"file twice": emailContent({ attachments: [one, one] }),
			NUL: mail("DYTEST \0"),
			"NUL in the subject": emailContent({ subject: "DYTEST \0" }),
			surrogate: mail("DYTEST \ud800"),
			"long text": mail("x".repeat(100_001)),
			"unknown field": { ...emailContent(), html: "<b>DYTEST</b>" },
			"missing field": { channel: "email", to: [], body: "DYTEST" },
			"no recipient address": emailContent({ to: ["DYTEST"] }),
			nothing: null,
		}))
			expect([reason, unchanged(() => api.save(draft.id, 1, content))]).toMatchObject([
				reason,
				INVALID,
			]);
		for (const expectedRev of [0, -1, 1.5, "1", null, 2 ** 53])
			expect(
				unchanged(() => api.save(draft.id, expectedRev as number, mail("DYTEST"))),
			).toMatchObject(INVALID);
		const body = JSON.stringify({ expectedRev: 1, content: mail("DYTEST") });
		for (const sent of [
			"",
			"null",
			"[]",
			body.slice(0, -1),
			`${body}${body}`,
			body.replace('"expectedRev":1', '"expectedRev":1,"expectedRev":1'),
			body.padEnd(DRAFT_REQUEST_BYTES + 1),
		])
			expect(unchanged(() => api.post(revisions, Buffer.from(sent)))).toMatchObject(INVALID);
		const wrongText = Buffer.concat([Buffer.from(body), Buffer.from([0xff])]);
		expect(unchanged(() => api.post(revisions, wrongText))).toMatchObject(INVALID);
		// A draft's own files may stay, move and go, and a request may be as large as it says.
		const both = JSON.stringify({
			expectedRev: 1,
			content: emailContent({ attachments: [two, one] }),
		});
		const kept = saved(api.post(revisions, Buffer.from(both.padEnd(DRAFT_REQUEST_BYTES))));
		expect(kept.revision.content).toMatchObject({ attachments: [two, one] });
		saved(api.save(draft.id, 2, emailContent()));
		// What was dropped is no longer the draft's.
		expect(
			unchanged(() => api.save(draft.id, 3, emailContent({ attachments: [one] }))),
		).toMatchObject(INVALID);
	});
	it("refuses a sent and a discarded draft, but still shows them", () => {
		for (const state of ["sent", "discarded"] as const) {
			const created = api.box.create(emailContent());
			api.setState(created.draft.id, state);
			for (const content of [mail("DYTEST later"), created.revision.content])
				expect(unchanged(() => api.save(created.draft.id, 1, content))).toMatchObject(INVALID);
			expect(api.get(at(created))).toMatchObject({ status: 200, value: { draft: { state } } });
		}
	});
	it("saves a chat draft in its thread only", () => {
		const accountId = api.chatAccount();
		const conversationId = newId();
		const content = chatContent();
		const { draft } = api.box.create(content, { accountId, conversationId });
		const moved = [
			{ ...content, threadTs: "100.300" },
			{ ...content, threadTs: null },
			{ ...content, broadcast: true },
			emailContent(),
		];
		for (const other of moved)
			expect(unchanged(() => api.save(draft.id, 1, other))).toMatchObject(INVALID);
		const now = saved(api.save(draft.id, 1, chatContent("<!channel> DYTEST")));
		expect(codes(now.revision.flags)).toEqual(["MASS_MENTION"]);
		expect(
			api.f.session.store.read((db) =>
				db.get("SELECT kind,data_class FROM main.events ORDER BY seq DESC LIMIT 1"),
			),
		).toEqual({ kind: "drafts.changed", data_class: "slack.content" });
	});
	it("knows no draft of an account that was removed", () => {
		const accountId = api.chatAccount();
		const current = api.box.create(chatContent(), { accountId, conversationId: newId() });
		const { account, accounts, database } = api.box;
		database.write((scope) => {
			const record = accounts.get(scope, account.userId, accountId);
			if (!record) throw new Error("DYTEST account missing");
			const leaving = accounts.replace(
				scope,
				{ ...record.account, status: "disconnecting" },
				record.generation,
			);
			accounts.retire(scope, account.userId, accountId, leaving.generation);
		});
		expect(unchanged(() => api.get(at(current)))).toMatchObject(NOT_FOUND);
		expect(
			unchanged(() => api.save(current.draft.id, 1, chatContent("DYTEST later"))),
		).toMatchObject(NOT_FOUND);
	});
});

describe("a mailbox that changes under a draft", () => {
	const stale = expect.objectContaining({ code: "NATIVE_FLAGS_CHANGED" });
	it("needs the same text again after a mail that repeats a number arrived", async () => {
		const { draft } = api.box.create(emailContent());
		const content = mail("DYTEST invoice 8800553535");
		const first = saved(api.save(draft.id, 1, content));
		expect(codes(first.revision.flags)).toEqual(["NEW_RECIPIENT"]);
		await api.box.receive({ body: "Your invoice 8800553535" });
		// Between the save and the proposal.
		expect(await refusal(() => api.propose(first))).toEqual(stale);
		const second = saved(api.save(draft.id, 2, content));
		expect(second.draft.rev).toBe(3);
		expect(codes(second.revision.flags)).toEqual(["CROSS_THREAD_DATA", "NEW_RECIPIENT"]);
		expect(saved(unchanged(() => api.save(draft.id, 3, content)))).toEqual(second);
		expect((await api.approve(api.propose(second).id)).state).toBe("APPROVED");
	});
	it("refuses the approval of a proposal that is older than such a mail", async () => {
		const { draft } = api.box.create(emailContent());
		const content = mail("DYTEST contract 9900663636");
		const proposed = api.propose(saved(api.save(draft.id, 1, content)));
		await api.box.receive({ body: "Your contract 9900663636" });
		expect(await refusal(() => api.approve(proposed.id))).not.toBe("accepted");
		expect(api.stored(proposed.id).state).toBe("PENDING_APPROVAL");
		const again = saved(api.save(draft.id, 2, content));
		expect(again.draft.rev).toBe(3);
		expect(api.stored(proposed.id).state).toBe("SUPERSEDED");
		expect((await api.approve(api.propose(again).id)).state).toBe("APPROVED");
	});
	it("still sends a draft after the other message was deleted", async () => {
		const other = await api.box.receive({ body: "Your ticket 7700442424" });
		const { draft } = api.box.create(emailContent());
		const content = mail("DYTEST ticket 7700442424");
		const now = saved(api.save(draft.id, 1, content));
		expect(codes(now.revision.flags)).toEqual(["CROSS_THREAD_DATA", "NEW_RECIPIENT"]);
		api.box.remove(other);
		// Fewer flags than the owner has seen are no reason for a new revision.
		expect(saved(unchanged(() => api.save(draft.id, 2, content)))).toEqual(now);
		expect((await api.approve(api.propose(now).id)).state).toBe("APPROVED");
	});
	it("keeps a warning through an edit while the other message waits to be parsed again", async () => {
		const other = await api.box.receive({ body: "Your order 6600331313" });
		const { draft } = api.box.create(emailContent());
		const chat = api.box.create(chatContent(), {
			accountId: api.chatAccount(),
			conversationId: newId(),
		}).draft;
		saved(api.save(draft.id, 1, mail("DYTEST order 6600331313")));
		saved(api.save(chat.id, 1, chatContent("DYTEST order 6600331313")));
		api.box.unparse(other);
		const now = saved(api.save(draft.id, 2, mail("DYTEST about 6600331313")));
		expect(codes(now.revision.flags)).toEqual(["CROSS_THREAD_DATA", "NEW_RECIPIENT"]);
		const { id } = api.propose(now);
		expect(api.stored(id).flags).toEqual(now.revision.flags);
		expect((await api.approve(id)).state).toBe("APPROVED");
		const chatNow = saved(api.save(chat.id, 2, chatContent("DYTEST about 6600331313")));
		expect(codes(chatNow.revision.flags)).toEqual(["CROSS_THREAD_DATA"]);
		api.box.remove(other);
	});
});

describe("altered rows", () => {
	const corrupt = (work: string, ...values: string[]): void =>
		corruptRevisionStorage(
			{ filename: api.f.storage.database, store: api.f.session.store, key: api.key },
			(database) => {
				database.prepare(work).run(...values);
			},
		);
	const refusesAll = (current: NativeRevision): void => {
		for (const path of ["", "/revisions", "/revisions?afterRev=1"])
			expect(unchanged(() => api.get(at(current, path)))).toMatchObject(UNAVAILABLE);
		expect(
			unchanged(() => api.get(`/api/v1/drafts?conversationId=${current.draft.conversationId}`)),
		).toMatchObject(UNAVAILABLE);
		expect(
			unchanged(() => api.save(current.draft.id, current.draft.rev, mail("DYTEST later"))),
		).toMatchObject(UNAVAILABLE);
	};
	const answered = async (): Promise<NativeRevision> => {
		const draft = api.box.answer(await api.box.receive());
		return api.box.append(draft, mail("DYTEST second"));
	};

	it("gives nothing of a draft whose row was changed", async () => {
		const moved = await answered();
		const to = newId();
		api.f.session.store.write((tx) =>
			tx.run(
				"UPDATE main.native_drafts SET payload=json_set(payload,'$.draft.conversationId',?) WHERE id=?",
				[to, moved.draft.id],
			),
		);
		refusesAll({ ...moved, draft: { ...moved.draft, conversationId: to } });
		const signed = await answered();
		api.f.session.store.write((tx) =>
			tx.run("UPDATE main.native_drafts SET mac=? WHERE id=?", ["0".repeat(64), signed.draft.id]),
		);
		refusesAll(signed);
	});
	it("gives nothing of a draft with a changed revision, even an earlier one", async () => {
		for (const rev of [1, 2]) {
			const current = await answered();
			corrupt(
				`UPDATE native_draft_revisions SET mac=? WHERE draft_id=? AND rev=${rev}`,
				"0".repeat(64),
				current.draft.id,
			);
			refusesAll(current);
		}
	});
	it("doesn't save over a changed proposal or a changed link to the answered mail", async () => {
		const { draft } = await answered();
		const now = saved(api.save(draft.id, 2, mail("DYTEST proposed")));
		const { id } = api.propose(now);
		const before = api.stored(id);
		const set = (mac: unknown) =>
			api.f.session.store.write((tx) =>
				tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [mac as string, id]),
			);
		const mac = api.f.session.store.read((db) =>
			db.get<{ mac: string }>("SELECT mac FROM main.outbox WHERE id=?", [id]),
		)?.mac;
		set("0".repeat(64));
		expect(unchanged(() => api.save(draft.id, 3, mail("DYTEST later")))).toMatchObject(UNAVAILABLE);
		set(mac);
		expect(api.stored(id)).toEqual(before);
		api.f.session.store.write((tx) => {
			const row = tx.get<{ payload: string }>(
				"SELECT payload FROM main.native_reply_sources WHERE draft_id=?",
				[draft.id],
			);
			tx.run("DELETE FROM main.native_reply_sources WHERE draft_id=?", [draft.id]);
			tx.run(
				"INSERT INTO main.native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
				[draft.id, String(row?.payload), "0".repeat(64)],
			);
		});
		expect(unchanged(() => api.save(draft.id, 3, mail("DYTEST later")))).toMatchObject(UNAVAILABLE);
		expect(api.get(at(now))).toMatchObject({ status: 200, value: shown(stored(now)) });
	});
	it("gives nothing when the draft's account is of another channel", () => {
		refusesAll(
			api.box.create(emailContent(), { accountId: api.chatAccount(), conversationId: newId() }),
		);
	});
});

describe("devices", () => {
	it("lets a device without the draft right read only, and one without rights nothing", async () => {
		const own = await open();
		const current = own.box.create(emailContent(), { conversationId: null });
		const content = mail("DYTEST by a reader");
		const list = `/api/v1/drafts?conversationId=${newId()}`;
		own.setRights(1);
		expect(own.get(at(current))).toMatchObject({ status: 200, value: shown(current) });
		expect(unchanged(() => own.save(current.draft.id, 1, content), own)).toMatchObject(FORBIDDEN);
		// It learns nothing about the draft that way either.
		expect(own.save(newId(), 1, content)).toMatchObject(FORBIDDEN);
		own.setRights(8);
		for (const path of [list, at(current), at(current, "/revisions")])
			expect(own.get(path)).toMatchObject(FORBIDDEN);
		own.setRights(31);
		for (const forged of [api.client.peer, own.unconfirmed.peer, {}] as never[]) {
			for (const path of [list, at(current), at(current, "/revisions")])
				expect(own.get(path, forged)).toMatchObject(FORBIDDEN);
			expect(unchanged(() => own.save(current.draft.id, 1, content, forged), own)).toMatchObject(
				FORBIDDEN,
			);
		}
		saved(own.save(current.draft.id, 1, content));
	});
	it("stores nothing for a device that is revoked before or after the write", async () => {
		const own = await open();
		const { session, native } = own.f;
		const current = own.box.create(emailContent());
		const id = idOf(own.client);
		for (const [order, code] of [
			["before", "PROPOSAL_STALE"],
			["after", "DEVICE_REVOKED"],
		]) {
			const proof = await native.pins.verify(own.user, PIN, revokePinScope(id));
			const before = own.tables();
			const work = () =>
				operate(own, "draft", current, (save, tx) => {
					const revoke = () => native.registry.revoke(tx, id, { kind: "device", id, proof });
					if (order === "before") revoke();
					save();
					if (order === "after") revoke();
				});
			await expect(refusal(work)).resolves.toMatchObject({ code });
			expect(own.tables()).toEqual(before);
		}
		const proof = await native.pins.verify(own.user, PIN, revokePinScope(id));
		session.store.write((tx) => native.registry.revoke(tx, id, { kind: "device", id, proof }));
		expect(own.get(at(current))).toMatchObject(FORBIDDEN);
		expect(
			unchanged(() => own.save(current.draft.id, 1, mail("DYTEST by a lost device")), own),
		).toMatchObject(FORBIDDEN);
		expect(stored(current, own)).toEqual(current);
	});
});

it("refuses a save while its session closes", async () => {
	const own = await open();
	const { session, storage } = own.f;
	const current = own.box.create(emailContent());
	let closing: Promise<void> | undefined;
	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => {
		closing ??= session.close();
		return now;
	});
	expect(own.save(current.draft.id, 1, mail("DYTEST too late"))).toMatchObject(UNAVAILABLE);
	vi.restoreAllMocks();
	expect(closing).toBeDefined();
	expect(own.get(at(current))).toMatchObject(UNAVAILABLE);
	await closing;
	const reopened = await storage.open({ masterKey: storage.key() });
	expect(
		reopened.store.read((db) =>
			db.all("SELECT rev FROM main.native_draft_revisions WHERE draft_id=?", [current.draft.id]),
		),
	).toEqual([{ rev: 1 }]);
});

it.each(["read", "draft"] as const)(
	"undoes a finished %s once its context is closed",
	async (right) => {
		const own = await open();
		const current = own.box.create(emailContent());
		const before = own.tables();
		const work = () =>
			operate(own, right, current, (save) => {
				if (right === "draft") save();
				nativeOutboxContext(own.f.session).close();
			});
		await expect(refusal(work)).resolves.toMatchObject({ code: "UNAVAILABLE" });
		expect(own.tables()).toEqual(before);
		expect(own.get(at(current))).toMatchObject(UNAVAILABLE);
	},
);

it("reads and saves new drafts while the hub has no mail tables, but no replies", async () => {
	const own = await open(false);
	const created = own.box.create(emailContent());
	const chat = own.box.create(chatContent(), {
		accountId: own.chatAccount(),
		conversationId: newId(),
	});
	expect(saved(own.save(created.draft.id, 1, mail("DYTEST 4711081504"))).draft.rev).toBe(2);
	expect(saved(own.save(chat.draft.id, 1, chatContent("DYTEST 4711081504"))).draft.rev).toBe(2);
	const reply = own.box.create(emailContent(), { conversationId: newId() });
	expect(own.get(at(reply))).toMatchObject({ status: 200, value: shown(reply) });
	expect(own.get(at(reply, "/revisions"))).toMatchObject({ status: 200 });
	expect(own.get(`/api/v1/drafts?conversationId=${reply.draft.conversationId}`)).toMatchObject({
		status: 200,
		value: { drafts: [reply.draft] },
	});
	expect(unchanged(() => own.save(reply.draft.id, 1, mail("DYTEST later")), own)).toMatchObject(
		UNAVAILABLE,
	);
	expect(
		saved(
			unchanged(() => own.save(reply.draft.id, 2, mail("DYTEST later")), own),
			"conflict",
		),
	).toEqual(shown(reply));
});

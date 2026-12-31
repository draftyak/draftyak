import { readFileSync } from "node:fs";
import { type Schema, Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import type * as z from "zod";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import { schema, path as schemaPath } from "../scripts/spec/inbox-api.ts";
import {
	ConversationDrafts,
	ConversationPage,
	DraftDiscardRequest,
	DraftDiscardResult,
	DraftRevisionPage,
	DraftSaveRequest,
	DraftSaveResult,
	DraftSendRequest,
	DraftSendResult,
	INBOX_API_SCHEMAS,
	INBOX_PAGE_ITEMS,
	MessageBody,
	MessagePage,
	OutboxPage,
	PageCursor,
	ReplyDraftRequest,
	ReplyDraftResult,
} from "../src/inbox-api.ts";
import {
	draft,
	draftRevision,
	emailConversation,
	emailDraftContent,
	emailMessage,
	scheduledItem,
	ulid,
} from "./entity-fixtures.ts";

const account = ulid(700);
const conversation = ulid(701);
const row = (n: number, at: number | null) => ({
	...emailConversation,
	id: ulid(n),
	accountId: account,
	lastMessageAt: at,
});
const message = (n: number, at: number) => ({
	...emailMessage,
	id: ulid(n),
	accountId: account,
	conversationId: conversation,
	sentAt: at,
});
const item = (n: number) => ({ ...scheduledItem, id: ulid(n), accountId: account });
const revision = (rev: number) => ({ ...draftRevision, draftId: draft.id, rev });
const savedDraft = (n: number, at: number) => ({
	...draft,
	id: ulid(n),
	conversationId: conversation,
	createdAt: at,
	updatedAt: at,
});

const conversations = {
	accountId: account,
	conversations: [row(5, 300), row(4, 200), row(3, 200), row(9, null)],
	nextBefore: `200.${ulid(3)}`,
};
const messages = {
	conversationId: conversation,
	messages: [message(2, 300), message(8, 200), message(1, 200)],
	nextBefore: null,
};
const body = {
	messageId: ulid(1),
	conversationId: conversation,
	accountId: account,
	body: {
		text: "Hello [link 1: example.test]",
		removals: { hidden: 1, invisible: 0, quoted: 2, truncated: 0, uris: 0 },
		links: [{ index: 1, host: "example.test" }],
		suspectedInstructions: false,
	},
	bodyRefusal: null,
	attachments: [{ filename: null, mimeType: "text/plain", size: 3, sha256: "a".repeat(64) }],
};
const drafts = { conversationId: conversation, drafts: [savedDraft(3, 20), savedDraft(2, 10)] };
const history = { draftId: draft.id, revisions: [revision(4), revision(5)], nextAfterRev: 5 };
const save = { expectedRev: 5, content: emailDraftContent };
const saved = {
	outcome: "saved",
	current: { draft: { ...draft, rev: 5 }, revision: revision(5) },
};
const { current } = saved;
const messageId = ulid(1);
const discardedDraft = { ...current, draft: { ...current.draft, state: "discarded" } };
const send = {
	expectedRev: 5,
	schedule: {
		kind: "at",
		notBefore: 1_798_819_200_000,
		zone: "America/Chicago",
		localWallTime: "2027-01-01T10:00-06:00",
		latenessSec: 3600,
		holdIfNewInbound: true,
	},
};
const pending = {
	...item(4),
	draftId: draft.id,
	rev: 5,
	notBefore: null,
	deliverBy: null,
	state: "PENDING_APPROVAL",
};
const waiting = { kind: "waiting", item: pending };
const refusedSend = { kind: "refused", reason: "FLAGS_CHANGED" };
const outbox = { accountId: account, items: [item(4), item(2)], nextBefore: ulid(2) };

const refused = (contract: z.ZodType, value: unknown): string[] => {
	const result = contract.safeParse(value);
	return result.success ? ["accepted"] : result.error.issues.map((issue) => issue.message);
};

describe("inbox API contract", () => {
	it.each([
		["ConversationPage", conversations],
		["MessagePage", messages],
		["MessageBody", body],
		["ConversationDrafts", drafts],
		["DraftRevisionPage", history],
		["DraftSaveRequest", save],
		["DraftSaveResult", saved],
		["ReplyDraftRequest", { mode: "reply" }],
		["ReplyDraftResult", { outcome: "created", messageId, current }],
		["ReplyDraftResult", { outcome: "refused", messageId, reason: "NO_RECIPIENTS" }],
		["DraftDiscardRequest", { expectedRev: 5 }],
		["DraftDiscardResult", { outcome: "discarded", current: discardedDraft }],
		["DraftDiscardResult", { outcome: "locked", reason: "APPROVED", current }],
		["DraftSendRequest", send],
		["DraftSendResult", waiting],
		["OutboxPage", outbox],
	])("accepts %s and refuses an extra member, in code and in JSON Schema", (name, value) => {
		const contract = INBOX_API_SCHEMAS[name] as z.ZodType;
		expect(contract.parse(value)).toEqual(value);
		expect(contract.safeParse({ ...value, approved: true }).success).toBe(false);
		const validator = new Validator(jsonSchemaOf(contract) as Schema, "2020-12", false);
		expect(validator.validate(value).valid).toBe(true);
		expect(validator.validate({ ...value, approved: true }).valid).toBe(false);
	});

	it("needs nothing from Node, because the browser uses it too", () => {
		const seen = new Set<string>();
		const visit = (file: URL): void => {
			if (seen.has(file.href)) return;
			seen.add(file.href);
			const imports = /^(?:import|export) (?!type )[^;]*? from "([^"]+)";$/gmu;
			for (const [, from = ""] of readFileSync(file, "utf8").matchAll(imports)) {
				expect(from, file.pathname).not.toMatch(/^node:/u);
				if (from.startsWith(".")) visit(new URL(from, file));
			}
		};
		visit(new URL("../src/inbox-api.ts", import.meta.url));
		expect(seen.size).toBeGreaterThan(5);
	});

	it("exports every contract in one schema file", () => {
		expect(schemaPath).toBe("schemas/inbox-api-v1.schema.json");
		expect(Object.keys(INBOX_API_SCHEMAS)).toHaveLength(14);
		const validator = new Validator(jsonSchemaOf(schema) as Schema, "2020-12", false);
		for (const value of [conversations, body, save, saved, send, waiting, refusedSend, outbox])
			expect(validator.validate(value).valid).toBe(true);
		expect(validator.validate({ accountId: account }).valid).toBe(false);
	});

	it("accepts empty pages", () => {
		for (const [contract, value] of [
			[ConversationPage, { accountId: account, conversations: [], nextBefore: null }],
			[MessagePage, { conversationId: conversation, messages: [], nextBefore: null }],
			[ConversationDrafts, { conversationId: conversation, drafts: [] }],
			[DraftRevisionPage, { draftId: draft.id, revisions: [], nextAfterRev: null }],
			[OutboxPage, { accountId: account, items: [], nextBefore: null }],
		] as const)
			expect(contract.parse(value)).toEqual(value);
	});

	it.each([
		[
			"another account's conversation",
			ConversationPage,
			conversations,
			"conversations",
			"accountId",
		],
		["another conversation's message", MessagePage, messages, "messages", "conversationId"],
		["a message of another account", MessagePage, messages, "messages", "accountId"],
		["another conversation's draft", ConversationDrafts, drafts, "drafts", "conversationId"],
		["another draft's revision", DraftRevisionPage, history, "revisions", "draftId"],
		["another account's proposal", OutboxPage, outbox, "items", "accountId"],
	])("refuses %s", (_name, contract, value, list, member) => {
		const rows = (value as Record<string, unknown>)[list] as Record<string, unknown>[];
		const changed = rows.map((entry, index) =>
			index === rows.length - 1 ? { ...entry, [member]: ulid(999) } : entry,
		);
		expect(contract.safeParse({ ...value, [list]: changed }).success).toBe(false);
	});

	it.each([
		["conversations", ConversationPage, conversations],
		["messages", MessagePage, messages],
		["drafts", ConversationDrafts, drafts],
		["items", OutboxPage, { ...outbox, nextBefore: null }],
	])("refuses %s that repeat or aren't newest first", (list, contract, value) => {
		const rows = (value as unknown as Record<string, unknown[]>)[list] as unknown[];
		expect(refused(contract, { ...value, [list]: rows.toReversed() })).toEqual([
			"not newest first",
		]);
		expect(refused(contract, { ...value, [list]: [rows[0], rows[0]] })).toEqual([
			"not newest first",
		]);
	});

	it("orders rows of the same instant by id", () => {
		const page = { ...conversations, conversations: [row(3, 200), row(4, 200)] };
		expect(refused(ConversationPage, page)).toEqual(["not newest first"]);
	});

	it("refuses a page of more than its limit", () => {
		const rows = Array.from({ length: INBOX_PAGE_ITEMS + 1 }, (_, index) => row(900 - index, 1));
		expect(ConversationPage.safeParse({ ...conversations, conversations: rows }).success).toBe(
			false,
		);
		expect(
			ConversationPage.safeParse({ ...conversations, conversations: rows.slice(1) }).success,
		).toBe(true);
	});

	it.each([
		["", false],
		["200", false],
		[`200.${ulid(3)}`, true],
		[`0.${ulid(3)}`, true],
		[`0200.${ulid(3)}`, false],
		[`-1.${ulid(3)}`, false],
		[`200.${ulid(3).toLowerCase()}`, false],
		[`200.${ulid(3)}&x=1`, false],
		[`200.${ulid(3)}\n`, false],
	])("reads the cursor %j as %s", (value, valid) => {
		expect(PageCursor.safeParse(value).success).toBe(valid);
	});

	it("shows a withheld body only without text or links", () => {
		const empty = { ...body.body, text: "", links: [] };
		expect(
			MessageBody.safeParse({ ...body, body: empty, bodyRefusal: "STRUCTURE_LIMIT" }).success,
		).toBe(true);
		for (const kept of [
			{ ...empty, text: "Hello" },
			{ ...empty, links: body.body.links },
		])
			expect(refused(MessageBody, { ...body, body: kept, bodyRefusal: "TIMEOUT" })).toEqual([
				"a withheld body carries no text",
			]);
		expect(MessageBody.safeParse({ ...body, bodyRefusal: "OTHER" }).success).toBe(false);
	});

	it.each([
		["text of 40,001 characters", { text: "a".repeat(40_001) }],
		["a lone surrogate", { text: "\ud800" }],
		["a negative count", { removals: { ...body.body.removals, hidden: -1 } }],
		["a link outside the limit", { links: [{ index: 513, host: "example.test" }] }],
		["a host with a space", { links: [{ index: 1, host: "example test" }] }],
	])("refuses a body with %s", (_name, change) => {
		expect(MessageBody.safeParse({ ...body, body: { ...body.body, ...change } }).success).toBe(
			false,
		);
	});

	it("refuses a history with a gap or a wrong next page", () => {
		expect(
			refused(DraftRevisionPage, { ...history, revisions: [revision(3), revision(5)] }),
		).toEqual(["not one draft's revisions in order"]);
		expect(refused(DraftRevisionPage, { ...history, nextAfterRev: 4 })).toEqual([
			"the next page starts elsewhere",
		]);
		expect(refused(DraftRevisionPage, { ...history, revisions: [] })).toEqual([
			"the next page starts elsewhere",
		]);
		expect(refused(OutboxPage, { ...outbox, nextBefore: ulid(4) })).toEqual([
			"the next page starts elsewhere",
		]);
	});

	it("takes neither an author nor flags from a save", () => {
		expect(DraftSaveRequest.safeParse({ ...save, author: draftRevision.author }).success).toBe(
			false,
		);
		expect(DraftSaveRequest.safeParse({ ...save, flags: [] }).success).toBe(false);
		expect(DraftSaveRequest.safeParse({ ...save, expectedRev: 0 }).success).toBe(false);
	});

	it("starts a reply with a mode only", () => {
		expect(ReplyDraftRequest.safeParse({ mode: "reply-all" }).success).toBe(true);
		expect(ReplyDraftRequest.safeParse({ mode: "forward" }).success).toBe(false);
		expect(ReplyDraftRequest.safeParse({}).success).toBe(false);
	});

	it("reports a started reply as an open draft, or why there is none", () => {
		const existing = { outcome: "existing", messageId, current };
		expect(ReplyDraftResult.safeParse(existing).success).toBe(true);
		expect(refused(ReplyDraftResult, { ...existing, current: discardedDraft })).toEqual([
			"not an open draft",
		]);
		const refusal = { outcome: "refused", messageId, reason: "RECIPIENT_LIMIT" };
		expect(ReplyDraftResult.safeParse(refusal)).toEqual({ success: true, data: refusal });
		for (const reason of ["INVALID_INPUT", "AMBIGUOUS_FROM", "AMBIGUOUS_REPLY_TO"])
			expect(ReplyDraftResult.safeParse({ ...refusal, reason }).success).toBe(true);
		for (const value of [
			{ outcome: "refused", messageId },
			{ outcome: "refused", messageId, reason: "OTHER" },
			{ outcome: "created", messageId },
			{ outcome: "created", messageId, reason: "NO_RECIPIENTS", current },
		])
			expect(ReplyDraftResult.safeParse(value).success).toBe(false);
	});

	it("names the message in every answer to a start", () => {
		const validator = new Validator(jsonSchemaOf(ReplyDraftResult) as Schema, "2020-12", false);
		for (const answer of [
			{ outcome: "created", current },
			{ outcome: "existing", current },
			{ outcome: "refused", reason: "NO_RECIPIENTS" },
		]) {
			expect(validator.validate({ ...answer, messageId }).valid).toBe(true);
			for (const value of [answer, { ...answer, messageId: "DYTEST" }]) {
				expect(ReplyDraftResult.safeParse(value).success).toBe(false);
				expect(validator.validate(value).valid).toBe(false);
			}
		}
	});

	it("says discarded only of a discarded draft, and what holds a locked one", () => {
		expect(DraftDiscardRequest.safeParse({ expectedRev: 0 }).success).toBe(false);
		expect(refused(DraftDiscardResult, { outcome: "discarded", current })).toEqual([
			"the draft isn't discarded",
		]);
		for (const value of [current, discardedDraft])
			expect(DraftDiscardResult.safeParse({ outcome: "conflict", current: value }).success).toBe(
				true,
			);
		const locked = { outcome: "locked", reason: "PENDING_APPROVAL", current };
		expect(DraftDiscardResult.safeParse(locked).success).toBe(true);
		expect(DraftDiscardResult.safeParse({ ...locked, reason: "SENT" }).success).toBe(false);
		expect(DraftDiscardResult.safeParse({ outcome: "locked", current }).success).toBe(false);
	});

	it("reports every outcome of a save with the draft as the hub holds it", () => {
		for (const outcome of ["saved", "conflict", "locked"])
			expect(DraftSaveResult.safeParse({ ...saved, outcome }).success).toBe(true);
		expect(DraftSaveResult.safeParse({ ...saved, outcome: "sent" }).success).toBe(false);
		expect(
			DraftSaveResult.safeParse({ ...saved, current: { ...saved.current, revision: revision(4) } })
				.success,
		).toBe(false);
	});

	it("takes nothing but a revision and a time from a request to send", () => {
		expect(DraftSendRequest.parse({ ...send, schedule: { kind: "now" } }).schedule).toEqual({
			kind: "now",
		});
		for (const more of [
			{ to: ["else@example.test"] },
			{ body: "Other text" },
			{ flags: [] },
			{ flagsHash: "a".repeat(64) },
			{ contentHash: "a".repeat(64) },
			{ accountId: account },
			{ footer: "" },
		])
			expect(DraftSendRequest.safeParse({ ...send, ...more }).success).toBe(false);
		for (const schedule of [
			undefined,
			{ kind: "at" },
			{ kind: "now", notBefore: send.schedule.notBefore },
			{ ...send.schedule, latenessSec: 60 },
			{ ...send.schedule, localWallTime: "2027-01-01T10:00" },
			{ ...send.schedule, approved: true },
		])
			expect(DraftSendRequest.safeParse({ ...send, schedule }).success).toBe(false);
		expect(DraftSendRequest.safeParse({ ...send, expectedRev: 0 }).success).toBe(false);
	});

	it("answers a request to send with a waiting item, the changed draft or one fixed reason", () => {
		const current = { kind: "conflict", current: saved.current };
		const processing = { kind: "refused", reason: "MAIL_PROCESSING" };
		for (const value of [waiting, current, refusedSend, processing])
			expect(DraftSendResult.parse(value)).toEqual(value);
		for (const value of [
			{ kind: "waiting" },
			{ kind: "approved", item: pending },
			{ kind: "refused", reason: "OTHER" },
			{ kind: "refused", reason: "DRAFT_LOCKED", current: saved.current },
			{ kind: "conflict", current: { ...saved.current, revision: revision(4) } },
		])
			expect(DraftSendResult.safeParse(value).success).toBe(false);
		for (const state of ["APPROVED", "SCHEDULED", "SENT", "SUPERSEDED"])
			expect(refused(DraftSendResult, { kind: "waiting", item: { ...pending, state } })).toEqual([
				"an item that isn't waiting for approval",
			]);
	});
});

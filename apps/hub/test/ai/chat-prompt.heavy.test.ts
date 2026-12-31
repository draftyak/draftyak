import { expect, it } from "vitest";
import { DraftingError } from "../../src/ai/errors.ts";
import { NativeDraftPrompts } from "../../src/ai/prompt.ts";
import { newId } from "../../src/kernel/ids.ts";
import { prepareChatPage } from "../../src/sync/chat-store.ts";
import { providerConsentFixture } from "../policy/provider-consent-fixture.ts";

it("refuses UNKNOWN chat coverage despite a real peer, current draft and available stored root", async () => {
	const fixture = await providerConsentFixture();
	let failure: unknown;
	let failed = false;
	try {
		const channelId = "C_DYTEST",
			threadTs = "1700000000.000001";
		const page = prepareChatPage({
			...fixture.ref,
			expectedCursor: null,
			expectedRevision: 0,
			cursor: "dytest-chat-page",
			changes: [
				{
					kind: "chat.message",
					channelId,
					ts: threadTs,
					sentAt: 1_700_000_000_000,
					author: { kind: "user", id: "U_DYTEST" },
					text: "DYTEST current chat context",
				},
			],
		});
		const lease = fixture.database.write((scope) => {
			const sql = fixture.database.sql(scope);
			const grant = fixture.authorizer.requirePeerDevice(sql, fixture.peer, "draft");
			const job = fixture.queue.enqueue(scope, {
				id: newId(),
				accountId: fixture.ref.accountId,
				ownerId: grant.ownerUserId,
				kind: "sync",
				refId: fixture.ref.pluginInstanceId,
			});
			const actual = fixture.queue.claim(scope, job.accountId, job.id);
			if (!actual) throw new Error("DYTEST original sync lease missing");
			return actual;
		});
		const applied = fixture.database.write((scope) => fixture.chat.applyPage(scope, lease, page));
		fixture.database.write((scope) => fixture.queue.complete(scope, applied.lease));
		const thread = fixture.database.write((scope) =>
			fixture.chat.readThread(scope, fixture.ref, { channelId, threadTs }),
		);
		expect(thread.availability).toBe("available");
		expect(thread.coverage).toEqual({ state: "unknown", reason: "provider-history-unproven" });
		expect(thread.messages).toHaveLength(1);
		expect(thread.messages[0]?.body.text).toBe("DYTEST current chat context");
		if (thread.conversationId === null) throw new Error("DYTEST native conversation missing");
		const binding = {
			draftId: newId(),
			accountId: fixture.ref.accountId,
			conversationId: thread.conversationId,
			channel: "chat" as const,
		};
		fixture.database.write((scope) => {
			const sql = fixture.database.sql(scope);
			const grant = fixture.authorizer.requirePeerDevice(sql, fixture.peer, "draft");
			const created = fixture.revisions.createInTransaction(sql, {
				...binding,
				author: { kind: "owner", id: grant.ownerUserId },
				content: { channel: "chat", threadTs, broadcast: false, body: "DYTEST owner draft" },
				flags: [],
			});
			expect(created.draft).toMatchObject({
				rev: 1,
				state: "open",
				conversationId: thread.conversationId,
			});
			expect(created.lockId).toBeNull();
		});
		const prompts = new NativeDraftPrompts(
			fixture.database,
			fixture.authorizer,
			fixture.accounts,
			fixture.revisions,
			undefined,
			fixture.chat,
		);
		// All other input/resource gates have genuine positive inputs. Available rows
		// still cannot manufacture the missing provider-history/membership evidence.
		expect(() =>
			fixture.database.write((scope) =>
				prompts.captureChat(scope, fixture.peer, {
					binding,
					expectedRev: 1,
					channelId,
					threadTs,
					model: "dytest-model",
				}),
			),
		).toThrow(DraftingError);
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		await fixture.close();
	} catch (cleanup) {
		if (failed) throw new AggregateError([failure, cleanup], "Chat capture test cleanup failed");
		throw cleanup;
	}
	if (failed) throw failure;
});

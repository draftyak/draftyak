import { afterEach, describe, expect, it } from "vitest";
import {
	planSlackOrganize,
	type SlackOrganizeAction,
	type SlackOrganizePlan,
	type SlackOrganizeState,
} from "../../src/channels/slack/organize.ts";
import { SlackCoreError } from "../../src/channels/slack/validation.ts";
import type { WorkScope } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MetadataAccountRef } from "../../src/sync/account-ref.ts";
import { NativeChatError, prepareChatPage } from "../../src/sync/chat-store.ts";
import { type ChatStoreFixture, chatStoreFixture } from "../sync/chat-store-fixture.ts";

const SHOWN: SlackOrganizeState = { archived: false, read: false };
const fixtures: ChatStoreFixture[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.close();
});

async function open(): Promise<ChatStoreFixture> {
	const fixture = await chatStoreFixture();
	fixtures.push(fixture);
	return fixture;
}

/** Syncs one synthetic message into the account and returns its conversation. */
function synced(fixture: ChatStoreFixture, ref: MetadataAccountRef): string {
	const { database, queue, chat } = fixture.initial;
	const lease = database.write((scope) => {
		const job = queue.enqueue(scope, {
			id: newId(),
			accountId: ref.accountId,
			ownerId: fixture.account.account.userId,
			kind: "sync",
			refId: ref.pluginInstanceId,
		});
		return queue.claim(scope, ref.accountId, job.id);
	});
	if (!lease) throw new Error("DYTEST sync job was not claimable");
	const page = prepareChatPage({
		...ref,
		expectedCursor: null,
		expectedRevision: 0,
		cursor: "page-1",
		changes: [
			{
				kind: "chat.message",
				channelId: "C_DYTEST",
				ts: "1700000000.000001",
				sentAt: 1_700_000_000_000,
				author: { kind: "user", id: "U_DYTEST" },
				text: "DYTEST message",
			},
		],
	});
	const result = database.write((scope) => {
		const applied = chat.applyPage(scope, lease, page);
		queue.complete(scope, applied.lease);
		return applied;
	});
	const [conversationId] = result.changedConversationIds;
	if (!conversationId) throw new Error("DYTEST conversation was not stored");
	return conversationId;
}

function plan(
	fixture: ChatStoreFixture,
	ref: MetadataAccountRef,
	conversationId: string,
	action: string = "archive",
	current: SlackOrganizeState = SHOWN,
	also: (scope: WorkScope) => void = () => {},
): SlackOrganizePlan {
	return fixture.initial.database.write((scope) => {
		also(scope);
		return planSlackOrganize(
			fixture.initial,
			scope,
			ref,
			{ conversationId, action: action as SlackOrganizeAction },
			current,
		);
	});
}

function stored(fixture: ChatStoreFixture): unknown {
	return fixture.initial.database.write((scope) =>
		[
			"accounts",
			"chatcontent_channels",
			"chatcontent_checkpoints",
			"chatcontent_messages",
			"chatcontent_threads",
			"events",
			"jobs",
		].map((table) => fixture.initial.database.sql(scope).all(`SELECT * FROM main.${table}`)),
	);
}

describe("local organize for Slack", () => {
	it("changes one of the hub's own flags and nothing that belongs to Slack", async () => {
		const fixture = await open();
		const conversationId = synced(fixture, fixture.ref);
		const before = stored(fixture);

		const cases: [SlackOrganizeAction, SlackOrganizeState, SlackOrganizeState, boolean][] = [
			["archive", SHOWN, { archived: true, read: false }, true],
			["archive", { archived: true, read: true }, { archived: true, read: true }, false],
			["unarchive", { archived: true, read: true }, { archived: false, read: true }, true],
			["read", { archived: true, read: false }, { archived: true, read: true }, true],
			["unread", { archived: true, read: true }, { archived: true, read: false }, true],
			["unread", SHOWN, SHOWN, false],
		];
		for (const [action, current, next, changed] of cases)
			expect(plan(fixture, fixture.ref, conversationId, action, current)).toEqual({
				conversationId,
				...next,
				changed,
				changedAtSlack: false,
			});
		expect(stored(fixture)).toEqual(before);
	});

	it("refuses another account's conversation and one it doesn't know", async () => {
		const fixture = await open();
		const { accounts, database } = fixture.initial;
		const other = database.write((scope) =>
			accounts.create(scope, {
				...fixture.account.account,
				id: newId(),
				pluginInstanceId: newId(),
				alias: "dytest-other-account",
			}),
		);
		const otherRef: MetadataAccountRef = {
			...fixture.ref,
			accountId: other.account.id,
			generation: other.generation,
			pluginInstanceId: other.account.pluginInstanceId,
		};
		const mine = synced(fixture, fixture.ref);
		const theirs = synced(fixture, otherRef);

		expect(plan(fixture, otherRef, theirs).changed).toBe(true);
		for (const [ref, conversationId] of [
			[fixture.ref, theirs],
			[otherRef, mine],
			[fixture.ref, newId()],
			[{ ...fixture.ref, pluginInstanceId: otherRef.pluginInstanceId }, mine],
			[{ ...fixture.ref, ownerEpoch: fixture.ref.ownerEpoch + 1 }, mine],
			[{ ...fixture.ref, generation: fixture.ref.generation + 1 }, mine],
		] as const)
			expect(() => plan(fixture, ref, conversationId)).toThrow(NativeChatError);
	});

	it("refuses a read-only account and conversations from before its last change", async () => {
		const fixture = await open();
		const { accounts, database } = fixture.initial;
		const old = synced(fixture, fixture.ref);
		const change = (mode: "full" | "read_only", generation: number): MetadataAccountRef => {
			const next = database.write((scope) =>
				accounts.replace(scope, { ...fixture.account.account, mode }, generation),
			);
			return { ...fixture.ref, mode, generation: next.generation };
		};
		const readOnly = change("read_only", fixture.ref.generation);
		const conversationId = synced(fixture, readOnly);
		expect(() => plan(fixture, readOnly, conversationId)).toThrow(NativeChatError);

		const full = change("full", readOnly.generation);
		expect(() => plan(fixture, full, old)).toThrow(NativeChatError);
		expect(plan(fixture, full, synced(fixture, full)).changed).toBe(true);
	});

	it("doesn't let a caller commit other writes once it refused a conversation", async () => {
		const fixture = await open();
		const { database, queue } = fixture.initial;
		const before = stored(fixture);
		const enqueue = (scope: WorkScope): void => {
			queue.enqueue(scope, {
				id: newId(),
				accountId: fixture.ref.accountId,
				ownerId: fixture.account.account.userId,
				kind: "sync",
				refId: fixture.ref.pluginInstanceId,
			});
		};
		expect(() =>
			database.write((scope) => {
				enqueue(scope);
				const command = { conversationId: newId(), action: "archive" } as const;
				expect(() =>
					planSlackOrganize(fixture.initial, scope, fixture.ref, command, SHOWN),
				).toThrow(NativeChatError);
			}),
		).toThrow();
		expect(stored(fixture)).toEqual(before);
	});

	it("refuses labels, unknown actions, odd commands and flags it can't read", async () => {
		const fixture = await open();
		const conversationId = synced(fixture, fixture.ref);
		for (const action of ["label", "unlabel", "toString", ""])
			expect(() => plan(fixture, fixture.ref, conversationId, action)).toThrow(SlackCoreError);
		for (const current of [null, { archived: false }])
			expect(() => plan(fixture, fixture.ref, conversationId, "read", current as never)).toThrow(
				SlackCoreError,
			);
		for (const command of [
			{ conversationId, action: "archive", channelId: "C_DYTEST" },
			{ conversationId: [conversationId], action: "archive" },
			{
				conversationId,
				get action() {
					return "archive";
				},
			},
		])
			expect(() =>
				fixture.initial.database.write((scope) =>
					planSlackOrganize(fixture.initial, scope, fixture.ref, command as never, SHOWN),
				),
			).toThrow(SlackCoreError);
	});
});

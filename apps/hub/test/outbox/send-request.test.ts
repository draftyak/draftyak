import { createHash } from "node:crypto";
import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftAttachment, DraftContent } from "@draftyak/protocol/entities/draft";
import type { FlagCode } from "@draftyak/protocol/flags";
import type { SendRefusal } from "@draftyak/protocol/inbox-api";
import type { ChatConversationChange } from "@draftyak/protocol/normalized-change";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import { signStatement } from "@draftyak/protocol/sign";
import type { Schedule, ScheduleAt } from "@draftyak/protocol/snapshot";
import { parseStatement } from "@draftyak/protocol/statements";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import type { NativeProposalProviderSet } from "../../src/outbox/proposal-providers.ts";
import type { NativeProposalFacts, NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { SendRequestOutcome } from "../../src/outbox/send-request.ts";
import type { Mailbox, MailboxParts } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedPlugins } from "../plugins/activation/approved-plugins.ts";
import type { Fixture } from "./propose-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ REPLY_SOURCE_MIGRATIONS, REPLY_SOURCE_NAMESPACE },
	{ EventLog },
	{ CHALLENGE_MIGRATIONS, ChallengeService },
	{ advanceEpochForRestore },
	{ JobQueue },
	{ newId },
	{ hasNewReply },
	{ createNativeProposalProviders },
	{ answerSendRequest, requestSendInTransaction },
	{ sendSnapshotFor },
	{ APPROVAL_MIGRATIONS, SendApprovalVerifier },
	{ endNativePluginSends },
	{ CONTENT_MIGRATIONS },
	{ CHAT_CONTENT_MIGRATIONS },
	{ RAW_CONTENT_MIGRATIONS },
	{ bindingOf, emailContent, mailbox },
	{ approvedPlugins, PLUGIN_NAMESPACES },
	{ channelChange, chatRoom, messageChange },
	{ fixture, native },
] = await Promise.all([
	import("../../src/drafts/reply-source.ts"),
	import("../../src/events/log.ts"),
	import("../../src/identity/challenges.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/outbox/claim.ts"),
	import("../../src/outbox/proposal-providers.ts"),
	import("../../src/outbox/send-request.ts"),
	import("../../src/outbox/send-snapshot.ts"),
	import("../../src/outbox/verifier.ts"),
	import("../../src/outbox/void-triggers.ts"),
	import("../../src/sync/apply.ts"),
	import("../../src/sync/chat-store.ts"),
	import("../../src/sync/raw-store.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../plugins/activation/approved-plugins.ts"),
	import("./chat-room-fixture.ts"),
	import("./propose-fixture.ts"),
]);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// The morning before the clocks in Chicago skip from 02:00 to 03:00, long after every saved draft.
const START = Date.UTC(2040, 2, 10, 12);
const ZONE = "America/Chicago";
const FOOTER = "DYTEST footer";
const NOW: Schedule = { kind: "now" };
const at = (notBefore: number, more: Partial<ScheduleAt> = {}): ScheduleAt => ({
	kind: "at",
	notBefore,
	zone: ZONE,
	localWallTime: renderLocalWallTime(notBefore, ZONE),
	latenessSec: 3600,
	holdIfNewInbound: true,
	...more,
});
const SOON = at(START + 60 * MINUTE);
const LATER = at(START + 90 * MINUTE);
const TABLES = [
	"accounts",
	"native_drafts",
	"native_draft_revisions",
	"native_draft_locks",
	"outbox",
	"approvals",
	"audit_events",
	"events",
];

let f: Fixture;
let peer: Fixture["device"]["peer"];
let box: Mailbox;
let set: NativeProposalProviderSet;
let plugins: ApprovedPlugins;
/** The approved plugin instances that the accounts belong to. */
const instances = { email: "", chat: "" };
const opened: { destroy(): void }[] = [];
beforeAll(async () => {
	f = await fixture({
		providers: null,
		extraMigrations: {
			challenges: CHALLENGE_MIGRATIONS,
			verifier: APPROVAL_MIGRATIONS,
			content: CONTENT_MIGRATIONS,
			chatcontent: CHAT_CONTENT_MIGRATIONS,
			rawcontent: RAW_CONTENT_MIGRATIONS,
			[REPLY_SOURCE_NAMESPACE]: REPLY_SOURCE_MIGRATIONS,
			...PLUGIN_NAMESPACES,
		},
	});
	peer = f.device.peer;
	const { store, audit, registry: devices } = f.native;
	plugins = await approvedPlugins({ store, audit, devices });
}, 60_000);
beforeEach(async () => {
	f.time.wall = START;
	for (const channel of ["email", "chat"] as const)
		instances[channel] = await plugins.switchOn(channel);
	box = openMailbox();
	set = start(FOOTER);
});
afterEach(() => {
	for (const part of opened.splice(0)) part.destroy();
});
afterAll(async () => {
	await plugins?.close();
	await f?.close();
});

const owner = (): string => native.owner(f.native);
function parts(): MailboxParts {
	const { store, audit, registry: devices, key } = f.native;
	return { store, audit, devices, key, ownerUserId: owner() };
}
function openMailbox(pluginInstanceId = instances.email): Mailbox {
	const made = mailbox({ ...parts(), pluginInstanceId });
	opened.push(made);
	return made;
}
/** The hub's proposals as they start with this footer; without one it knows no facts. */
function start(footer: string | undefined): NativeProposalProviderSet {
	const made = createNativeProposalProviders(
		parts(),
		f.native.key,
		footer === undefined ? undefined : { footer },
	);
	opened.push({ destroy: () => made.close() });
	f.replaceTarget(made.providers);
	return made;
}
/** The draft with the flags that the hub computes for it, as the owner's save stores them. */
function save(draft: NativeRevision, content = draft.revision.content): NativeRevision {
	const { providers } = set;
	const next = { ...draft, revision: { ...draft.revision, content } };
	const flags = f.native.store.write((tx) =>
		providers.flags(tx, bindingOf(draft), next, {} as never),
	);
	if (flags === undefined) throw new Error("DYTEST flags unknown");
	return box.append(draft, content, { flags });
}
const mail = (more: Parameters<typeof emailContent>[0] = {}): NativeRevision =>
	save(box.create(emailContent(more)));

function ask(
	draft: NativeRevision,
	schedule: Schedule = NOW,
	expectedRev = draft.revision.rev,
): SendRequestOutcome | undefined {
	const { clock, target: proposals } = f;
	const { authorizer, identity } = f.native;
	return answerSendRequest(() =>
		proposals.write((tx, scope) =>
			requestSendInTransaction(
				{
					proposals,
					tx,
					scope,
					peer,
					grant: authorizer.requirePeerDevice(tx, peer, "draft"),
					accounts: box.accounts,
					revisions: box.revisions,
					replies: box.replies,
					providers: set.providers,
					hub: identity.hid,
					clock,
				},
				bindingOf(draft),
				{ expectedRev, schedule },
			),
		),
	);
}
function waiting(outcome: SendRequestOutcome | undefined): NativeProposalRecord {
	if (outcome?.kind !== "waiting") throw new Error(`DYTEST not waiting: ${reasonOf(outcome)}`);
	expect(outcome.record.state).toBe("PENDING_APPROVAL");
	return outcome.record;
}
const reasonOf = (outcome: SendRequestOutcome | undefined): string | undefined =>
	outcome?.kind === "refused" ? outcome.reason : outcome?.kind;
const tables = (): Readonly<Record<string, string>> =>
	f.native.store.read((db) =>
		Object.fromEntries(
			TABLES.map((table) => {
				const rows = db.all(`SELECT * FROM main.${table}`).map((row) => JSON.stringify(row));
				return [table, createHash("sha256").update(rows.sort().join("\n")).digest("hex")];
			}),
		),
	);
/** Runs a request that has to leave every table as it is. */
function unchanged<T>(request: () => T): T {
	const before = tables();
	const result = request();
	expect(tables()).toEqual(before);
	return result;
}
const refusedAs = (draft: NativeRevision, reason: SendRefusal, schedule: Schedule = NOW): void =>
	expect(unchanged(() => ask(draft, schedule))).toEqual({ kind: "refused", reason });
const items = ({ draft }: NativeRevision): readonly (readonly [string, string])[] =>
	f.native.store.read((db) =>
		db
			.all<{ id: string; state: string }>(
				"SELECT id,state FROM main.outbox WHERE draft_id=? ORDER BY audit_seq",
				[draft.id],
			)
			.map(({ id, state }) => [id, state] as const),
	);
const lockOf = (draft: NativeRevision): string | null =>
	box.revisions.current(bindingOf(draft)).lockId;
const change = (next: Partial<Account>, { account } = box, generation = 1): void => {
	box.database.write((scope) =>
		box.accounts.replace(scope, { ...account, ...next } as Account, generation),
	);
};
async function approve(id: string, flagsAcked: readonly FlagCode[]): Promise<void> {
	const { store, audit, registry, authorizer, identity, key: masterKey, pins } = f.native;
	const { clock, target } = f;
	const { privateKey } = f.device;
	const send = new SendApprovalVerifier(store, audit, registry, authorizer, {
		identity,
		target,
		masterKey,
		clock,
	});
	const challenges = new ChallengeService(store, audit, pins, registry, authorizer, {
		identity,
		send,
		clock,
	});
	try {
		const issued = challenges.issue(peer, { kind: "approval.send.v1", id, flagsAcked });
		const { kind, statement } = issued;
		const parsed = parseStatement(kind, fromBase64Url(statement) ?? new Uint8Array());
		if (!parsed) throw new Error("DYTEST statement missing");
		const signature = signStatement(kind, parsed, privateKey);
		await challenges.accept(peer, kind, { statement, signature, pin: native.PIN });
	} finally {
		challenges.lock();
		send.lock();
	}
}

const ROOT = "1700000000.000100";
function room(more: Partial<ChatConversationChange> = {}) {
	const chat = chatRoom({ ...parts(), pluginInstanceId: instances.chat });
	const channelId = more.channelId ?? "C0DYTEST";
	chat.apply(channelChange({ channelId, ...more }), messageChange(ROOT, { channelId }));
	const conversationId = chat.conversation(ROOT);
	const reply = (body: string, broadcast = false): NativeRevision =>
		save(
			box.create(
				{ channel: "chat", threadTs: ROOT, broadcast, body },
				{ accountId: chat.account.id, conversationId },
			),
		);
	return { ...chat, conversationId, reply };
}

/** The hub's own row for the bytes of a file. */
function storeBytes(bytes: Uint8Array, more: Readonly<Record<string, unknown>> = {}) {
	const blobId = newId();
	const { id: account_id, userId: user_id, pluginInstanceId: plugin_instance_id } = box.account;
	const row = {
		id: blobId,
		user_id,
		account_id,
		generation: 1,
		plugin_instance_id,
		mode: "full",
		owner_epoch: 0,
		state: "committed",
		created_at: 1000,
		expires_at: 2000,
		max_bytes: 1024,
		byte_count: bytes.byteLength,
		chunk_count: 1,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		...more,
	};
	f.native.store.write((tx) =>
		tx.run(
			`INSERT INTO main.rawcontent_objects(${Object.keys(row).join(",")}) VALUES(${Object.keys(row)
				.map(() => "?")
				.join(",")})`,
			Object.values(row) as (string | number)[],
		),
	);
	return blobId;
}
const BYTES = new TextEncoder().encode("DYTEST file");
const file = (blobId: string): DraftAttachment => ({
	blobId,
	filename: "dytest.txt",
	contentType: "text/plain",
	size: BYTES.byteLength,
	sha256: createHash("sha256").update(BYTES).digest("hex"),
});

describe("a request to send", () => {
	it("makes one waiting item from the saved mail and the account's facts", () => {
		const to = ["one@example.invalid", "two@example.invalid"];
		const cc = ["three@example.invalid"];
		const draft = mail({ to, cc, subject: "DYTEST subject", body: "DYTEST text\nin two lines" });
		const { id, accountId } = draft.draft;
		const record = waiting(ask(draft));
		expect(record.snapshot).toEqual({
			v: 1,
			hub: f.native.identity.hid,
			epoch: f.native.registry.currentState().epoch,
			outbox: record.id,
			account: accountId,
			conversation: null,
			body: { text: "DYTEST text\nin two lines", footer: FOOTER },
			attachments: [],
			schedule: NOW,
			source: { draft: id, rev: 2, authors: [{ kind: "owner", id: owner() }] },
			kind: "email",
			email: {
				from: box.account.address,
				to,
				cc,
				bcc: [],
				subject: "DYTEST subject",
				references: [],
			},
		});
		expect(record).toMatchObject({
			userId: owner(),
			rev: 2,
			dataClass: "gmail.content",
			flags: draft.revision.flags,
			requiredApprovals: 1,
			requiredUsers: [owner()],
			undoWindowMs: 10_000,
			expiresAt: START + DAY,
			notBefore: null,
			deliverBy: null,
			createdAt: START,
		});
		expect(record.flags).toHaveLength(3);
		expect(items(draft)).toEqual([[record.id, "PENDING_APPROVAL"]]);
		expect(lockOf(draft)).toBe(record.lockId);
	});
	it("freezes the chosen time, and waits no longer than until then", () => {
		const draft = mail();
		const record = waiting(ask(draft, SOON));
		expect(record.snapshot.schedule).toEqual(SOON);
		expect(record).toMatchObject({ expiresAt: SOON.notBefore - 10_000, notBefore: null });
		expect(items(draft)).toEqual([[record.id, "PENDING_APPROVAL"]]);
		expect(lockOf(draft)).toBe(record.lockId);
	});
	it("puts a reply into the thread of the mail it answers", async () => {
		const answered = await box.receive({
			threadId: "DYTEST-thread",
			headers: ["Message-ID: <two@example.org>", "References: <one@example.org>"],
		});
		const { snapshot } = waiting(ask(save(box.answer(answered))));
		expect(snapshot.conversation).toBe(answered.conversationId);
		expect(snapshot).toMatchObject({
			email: {
				threadId: "DYTEST-thread",
				inReplyTo: "<two@example.org>",
				references: ["<one@example.org>", "<two@example.org>"],
			},
		});
	});
	it("names the channel of a chat reply as the provider described it", () => {
		const chat = room({ memberCount: 7 });
		const record = waiting(ask(chat.reply("DYTEST <!here>", true)));
		expect(record.dataClass).toBe("slack.content");
		expect(record.snapshot).toMatchObject({
			kind: "chat",
			account: chat.account.id,
			conversation: chat.conversationId,
			body: { text: "DYTEST <!here>", footer: FOOTER },
			attachments: [],
			chat: {
				channelId: "C0DYTEST",
				channelName: "dytest-room",
				channelType: "private",
				external: true,
				shared: true,
				memberCount: 7,
				threadTs: ROOT,
				broadcast: true,
			},
		});
	});
	it("names everybody who wrote the draft and every file, but no storage id", () => {
		const ai = { kind: "ai", id: newId() } as const;
		const attachments = [file(storeBytes(BYTES))];
		const { snapshot } = waiting(
			ask(save(box.create(emailContent({ attachments }), { author: ai }))),
		);
		expect(snapshot.source.authors).toEqual([ai, { kind: "owner", id: owner() }]);
		expect(snapshot.attachments).toEqual(
			attachments.map(({ filename, contentType, size, sha256 }) => ({
				filename,
				contentType,
				size,
				sha256,
			})),
		);
	});
	it("approves nothing", () => {
		waiting(ask(mail()));
		waiting(ask(mail(), SOON));
		const approvals = f.native.store.read((db) => db.all("SELECT * FROM main.approvals"));
		expect(approvals).toEqual([]);
	});
});

describe("the same request again", () => {
	it.each([
		["now", NOW],
		["at a time", SOON],
	])("gives the item that already waits (%s)", (_name, schedule) => {
		const draft = mail();
		const [first, second] = [ask(draft, schedule), ask(draft, schedule)];
		expect(second).toEqual(first);
		expect(unchanged(() => ask(draft, { ...schedule }))).toEqual(first);
		expect(items(draft)).toHaveLength(1);
	});
	it("computes the flags once each time, and notices when they changed", async () => {
		const draft = mail({ body: "DYTEST number 1414213562" });
		const { facts, flags } = set.providers;
		const counted = { facts, flags: vi.fn(flags) };
		set = { ...set, providers: counted };
		f.replaceTarget(counted);
		const first = ask(draft);
		expect(counted.flags).toHaveBeenCalledTimes(1);
		expect(ask(draft)).toEqual(first);
		expect(counted.flags).toHaveBeenCalledTimes(2);
		await box.receive({ body: "Someone else's number is 1414213562" });
		refusedAs(draft, "FLAGS_CHANGED");
		refusedAs(draft, "FLAGS_CHANGED", SOON);
		expect(items(draft)).toHaveLength(1);
	});
	it("still gives it when a new request would come too late for the time", () => {
		const draft = mail();
		const first = ask(draft, SOON);
		f.time.wall = SOON.notBefore - 30_000;
		expect(unchanged(() => ask(draft, SOON))).toEqual(first);
		refusedAs(mail(), "SCHEDULE_TIME_INVALID", SOON);
	});
	it("replaces an item that nobody can approve any more", () => {
		const draft = mail();
		const old = waiting(ask(draft));
		f.time.wall = old.expiresAt - 1;
		refusedAs(draft, "DRAFT_LOCKED", at(START + 2 * DAY));
		f.time.wall = old.expiresAt;
		const next = waiting(ask(draft, at(START + 2 * DAY)));
		expect(items(draft)).toEqual([
			[old.id, "SUPERSEDED"],
			[next.id, "PENDING_APPROVAL"],
		]);
		expect(lockOf(draft)).toBe(next.lockId);
	});
	it.each([
		["the same time", SOON],
		["another time", LATER],
	])(
		"replaces an item that says something else than the hub would send now (%s)",
		(_name, time) => {
			const chat = room({ memberCount: 7 });
			const [draft, reply] = [mail(), chat.reply("DYTEST")];
			const old = [draft, reply].map((each) => waiting(ask(each, SOON)));
			set = start("DYTEST other footer");
			const next = waiting(ask(draft, time));
			expect(next.snapshot).toMatchObject({
				schedule: time,
				body: { footer: "DYTEST other footer" },
			});
			set = start(FOOTER);
			chat.apply(channelChange({ channelId: "C0DYTEST", memberCount: 8 }));
			const other = waiting(ask(reply, time));
			expect(other.snapshot).toMatchObject({ schedule: time, chat: { memberCount: 8 } });
			expect([...items(draft), ...items(reply)]).toEqual([
				[old[0]?.id, "SUPERSEDED"],
				[next.id, "PENDING_APPROVAL"],
				[old[1]?.id, "SUPERSEDED"],
				[other.id, "PENDING_APPROVAL"],
			]);
		},
	);
	it.each([
		["the same time", SOON],
		["another time", LATER],
	])("replaces a send that waits for replies once one came (%s)", async (_name, time) => {
		const threadId = "DYTEST-replies";
		const headers = ["Message-ID: <a@example.org>"];
		const draft = save(box.answer(await box.receive({ threadId, headers, internalDate: 990_000 })));
		const old = waiting(ask(draft, SOON));
		// It is older than the answered mail, so it is no new reply.
		await box.receive({ threadId, internalDate: 989_000 });
		expect(unchanged(() => ask(draft, SOON))).toEqual({ kind: "waiting", record: old });
		await box.receive({ threadId, internalDate: 991_000 });
		const next = waiting(ask(draft, time));
		expect(next.snapshot).toEqual({ ...old.snapshot, outbox: next.id, schedule: time });
		const { inboundWatermark: newest } = next;
		expect([old, next].map((record) => hasNewReply(record, newest))).toEqual([true, false]);
		expect(items(draft)).toEqual([
			[old.id, "SUPERSEDED"],
			[next.id, "PENDING_APPROVAL"],
		]);
	});
	it.each([
		["now", NOW],
		["at a time", at(SOON.notBefore, { holdIfNewInbound: false })],
	])("keeps a send that doesn't wait for replies when one came (%s)", async (_name, schedule) => {
		const threadId = "DYTEST-replies";
		const headers = ["Message-ID: <a@example.org>"];
		const draft = save(box.answer(await box.receive({ threadId, headers })));
		const first = ask(draft, schedule);
		await box.receive({ threadId, internalDate: 991_000 });
		expect(unchanged(() => ask(draft, schedule))).toEqual(first);
		refusedAs(draft, "DRAFT_LOCKED", LATER);
	});
});

describe("a request that comes too late", () => {
	it("gives the draft as it is now for another revision", () => {
		const first = box.create(emailContent());
		const draft = save(first, emailContent({ body: "DYTEST newer" }));
		const { draft: header, revision } = draft;
		for (const rev of [1, 3, Number.MAX_SAFE_INTEGER])
			expect(unchanged(() => ask(draft, NOW, rev))).toEqual({
				kind: "conflict",
				current: { draft: header, revision },
			});
		expect(items(draft)).toEqual([]);
		const { id } = waiting(ask(draft));
		expect(unchanged(() => ask(draft, NOW, 1))).toMatchObject({ kind: "conflict" });
		expect(items(draft)).toEqual([[id, "PENDING_APPROVAL"]]);
	});
	it("is refused while the draft waits with another time", () => {
		const [now, later] = [mail(), mail()];
		waiting(ask(now));
		waiting(ask(later, SOON));
		refusedAs(now, "DRAFT_LOCKED", SOON);
		for (const schedule of [
			NOW,
			at(SOON.notBefore + MINUTE),
			at(SOON.notBefore, { latenessSec: 900 }),
			at(SOON.notBefore, { holdIfNewInbound: false }),
			at(SOON.notBefore, {
				zone: "Etc/UTC",
				localWallTime: renderLocalWallTime(SOON.notBefore, "Etc/UTC"),
			}),
		])
			refusedAs(later, "DRAFT_LOCKED", schedule);
		expect([...items(now), ...items(later)].map(([, state]) => state)).toEqual([
			"PENDING_APPROVAL",
			"PENDING_APPROVAL",
		]);
	});
	it("is refused once the send is approved", async () => {
		const draft = mail();
		const { id } = waiting(ask(draft));
		await approve(id, ["NEW_RECIPIENT"]);
		expect(items(draft)).toEqual([[id, "APPROVED"]]);
		refusedAs(draft, "DRAFT_LOCKED");
		refusedAs(draft, "DRAFT_LOCKED", SOON);
	});
});

describe("a request that can't be sent", () => {
	it("is nobody's for another owner's draft", () => {
		const account = { ...box.account, id: newId(), userId: newId() };
		box.database.write((scope) => box.accounts.create(scope, account));
		const draft = box.create(emailContent(), { accountId: account.id });
		expect(unchanged(() => ask(draft))).toBeUndefined();
		expect(unchanged(() => ask(draft, NOW, 9))).toBeUndefined();
	});
	it.each<readonly [string, SendRefusal, Partial<Account>]>([
		["may only read", "ACCOUNT_READ_ONLY", { mode: "read_only" }],
		["is paused", "ACCOUNT_INACTIVE", { status: "paused" }],
		["is disconnecting", "ACCOUNT_INACTIVE", { status: "disconnecting" }],
		[
			"lost its sign-in",
			"ACCOUNT_INACTIVE",
			{ status: "credential_lost", deletionDeadline: START + DAY },
		],
	])("is refused for an account that %s", (_name, reason, next) => {
		const [draft, asked] = [mail(), mail()];
		waiting(ask(asked));
		change(next);
		refusedAs(draft, reason);
		for (const schedule of [NOW, SOON]) refusedAs(asked, reason, schedule);
		plugins.switchOff("email");
		refusedAs(draft, reason);
	});
	it.each([
		["email", "chat"],
		["chat", "email"],
	] as const)(
		"is refused while the plugin of its account is off (%s), and no other",
		async (channel, elsewhere) => {
			const make = { email: () => mail(), chat: () => room().reply("DYTEST") };
			const [draft, asked, other] = [make[channel](), make[channel](), make[elsewhere]()];
			const { id } = waiting(ask(asked));
			plugins.switchOff(channel);
			for (const schedule of [NOW, SOON])
				for (const each of [draft, asked]) refusedAs(each, "UNAVAILABLE", schedule);
			waiting(ask(other));
			endNativePluginSends(f.target).switchedOff({ pluginInstanceId: instances[channel] });
			refusedAs(asked, "UNAVAILABLE");
			expect(items(draft)).toEqual([]);
			expect(items(asked)).toEqual([[id, "NEEDS_REAPPROVAL"]]);
			await plugins.switchOn(channel);
			for (const each of [draft, asked]) waiting(ask(each));
		},
	);
	it("is refused for an account whose plugin was never approved", () => {
		const accountId = openMailbox(newId()).account.id;
		refusedAs(save(box.create(emailContent(), { accountId })), "UNAVAILABLE");
	});
	it("is refused without a recipient, and with a hidden one", () => {
		refusedAs(mail({ to: [] }), "RECIPIENT_MISSING");
		const bcc = ["hidden@example.invalid"];
		refusedAs(mail({ bcc }), "BCC_UNSUPPORTED");
		refusedAs(mail({ to: [], bcc }), "BCC_UNSUPPORTED");
		waiting(ask(mail({ to: [], cc: ["copy@example.invalid"] })));
	});
	it("is refused when the account doesn't hold a file's bytes", () => {
		const other = openMailbox().account.id;
		const stored = storeBytes(BYTES);
		waiting(ask(mail({ attachments: [file(stored)] })));
		for (const attachments of [
			[file(newId())],
			[file(stored), file(newId())],
			[{ ...file(stored), size: BYTES.byteLength + 1 }],
			[{ ...file(stored), sha256: "0".repeat(64) }],
			[file(storeBytes(BYTES, { account_id: other }))],
			[file(storeBytes(BYTES, { user_id: newId() }))],
			[file(storeBytes(BYTES, { generation: 2 }))],
			[file(storeBytes(BYTES, { plugin_instance_id: newId() }))],
			[file(storeBytes(BYTES, { mode: "read_only" }))],
			[file(storeBytes(BYTES, { state: "staged", sha256: "" }))],
		])
			refusedAs(mail({ attachments }), "ATTACHMENTS_UNAVAILABLE");
	});
	it("is refused for a mail that the channel can't carry", () => {
		for (const more of [
			{ subject: "DYTEST\u0007" },
			{ subject: "DYTEST\u007f" },
			{ to: ["j\u00f6rg@example.invalid"] },
			{ to: [`${"a".repeat(65)}@example.invalid`] },
			{ cc: ["j\u00f6rg@example.invalid"] },
		])
			refusedAs(mail(more), "CONTENT_UNSUPPORTED");
		waiting(ask(mail({ subject: "DYTEST\tK\u00f6ln" })));
	});
	it("is refused for a chat message that the channel can't carry", () => {
		const chat = room();
		for (const body of ["", " \n", "DYTEST\u0007", "x".repeat(40_000)])
			refusedAs(chat.reply(body), "CONTENT_UNSUPPORTED");
		waiting(ask(chat.reply("x".repeat(40_000 - FOOTER.length - 1))));
		// The hub can't post there at all, so no other text would help.
		refusedAs(room({ channelId: "C-DYTEST" }).reply("DYTEST"), "UNAVAILABLE");
		refusedAs(room({ archived: true }).reply("DYTEST"), "UNAVAILABLE");
	});
	it("is refused while the answered mail isn't stored", async () => {
		const headers = ["Message-ID: <a@example.org>"];
		const [read, gone, bare] = [
			await box.receive({ headers }),
			await box.receive({ headers }),
			await box.receive(),
		];
		const [first, second, third] = [read, gone, bare].map((record) => save(box.answer(record)));
		if (!first || !second || !third) throw new Error("DYTEST drafts missing");
		box.unparse(read);
		box.remove(gone);
		refusedAs(first, "MAIL_PROCESSING");
		await box.reparse(read, { headers });
		waiting(ask(first));
		refusedAs(second, "MAIL_MISSING");
		// A mail without an id of its own is stored too, and answered by its thread alone.
		expect(waiting(ask(third)).snapshot).toMatchObject({
			email: { threadId: bare.threadId, references: [] },
		});
	});
	it("is refused for a warning that the owner hasn't seen", async () => {
		const draft = mail({ body: "DYTEST number 2718281828" });
		await box.receive({ body: "Someone else's number is 2718281828" });
		refusedAs(draft, "FLAGS_CHANGED");
		const saved = save(draft);
		expect(saved.revision.flags).toHaveLength(draft.revision.flags.length + 1);
		expect(waiting(ask(saved)).flags).toEqual(saved.revision.flags);
	});
	it("is refused when the hub can't tell what it would send", () => {
		const plugin = { kind: "plugin", id: newId() } as const;
		refusedAs(box.create(emailContent(), { author: plugin }), "UNAVAILABLE");
		// No link says which mail this one answers, so none can be named as missing.
		refusedAs(box.create(emailContent(), { conversationId: newId() }), "UNAVAILABLE");
		const draft = mail();
		set = start(undefined);
		refusedAs(draft, "UNAVAILABLE");
	});
	it("fails without a cause when the hub's clock is behind the draft", () => {
		const draft = mail();
		f.time.wall = draft.draft.updatedAt - 1;
		expect(() => unchanged(() => ask(draft))).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE", message: "Native outbox unavailable" }),
		);
		expect(items(draft)).toEqual([]);
	});
});

describe("a request while mail waits for its parser", () => {
	const headers = ["Message-ID: <a@example.org>"];
	/** One attempt of a job to parse the mail, which fails. A new job has two of them. */
	function failParsing(refId: string, jobId = newId()): string {
		const queue = new JobQueue(box.database, new EventLog(box.database, f.clock.wallMs), f.clock);
		const { id: accountId } = box.account;
		box.database.write((scope) => {
			if (queue.get(scope, jobId) === undefined)
				queue.enqueue(scope, {
					id: jobId,
					accountId,
					ownerId: owner(),
					kind: "sync",
					refId,
					maxAttempts: 2,
				});
			const lease = queue.claim(scope, accountId, jobId);
			if (!lease) throw new Error("DYTEST job not claimed");
			queue.fail(scope, lease, 0);
		});
		return jobId;
	}

	it("goes through for other mail, in the draft's conversation or outside it", async () => {
		const threadId = "DYTEST-own";
		const answered = await box.receive({ threadId, headers });
		const drafts = [save(box.answer(answered)), mail(), room().reply("DYTEST")];
		for (const record of [await box.receive({ threadId }), await box.receive()])
			box.unparse(record);
		for (const draft of drafts) waiting(ask(draft));
		waiting(ask(mail(), SOON));
	});
	it("is refused for the warning that other mail brings once it's parsed", async () => {
		const draft = mail({ body: "DYTEST number 1618033988" });
		const other = await box.receive();
		box.unparse(other);
		waiting(ask(draft));
		await box.reparse(other, { body: "Someone else's number is 1618033988" });
		refusedAs(draft, "FLAGS_CHANGED");
	});
	it("is refused while the answered mail itself waits, and goes through afterwards", async () => {
		const answered = await box.receive({ headers });
		const draft = save(box.answer(answered));
		box.unparse(answered);
		refusedAs(draft, "MAIL_PROCESSING");
		refusedAs(draft, "MAIL_PROCESSING", SOON);
		await box.reparse(answered, { headers });
		waiting(ask(draft));
		// The item that waits now can't be approved then either.
		box.unparse(answered);
		refusedAs(draft, "MAIL_PROCESSING");
	});
	it("calls the answered mail missing once its last job failed, or once it's deleted", async () => {
		const answered = await box.receive({ headers });
		const draft = save(box.answer(answered));
		box.unparse(answered);
		const job = failParsing(answered.messageId);
		refusedAs(draft, "MAIL_PROCESSING");
		failParsing(answered.messageId, job);
		refusedAs(draft, "MAIL_MISSING");
		// A new job can still bring the text.
		failParsing(answered.messageId);
		refusedAs(draft, "MAIL_PROCESSING");
		box.remove(answered);
		refusedAs(draft, "MAIL_MISSING");
		// Other mail that waits doesn't change that.
		box.unparse(await box.receive());
		refusedAs(draft, "MAIL_MISSING");
	});
	it("calls it missing in another conversation, and after its account changed", async () => {
		const [moved, old] = [await box.receive({ headers }), await box.receive({ headers })];
		const drafts = [save(box.answer(moved)), save(box.answer(old))] as const;
		box.relabel(moved, ["INBOX"], "DYTEST-elsewhere");
		refusedAs(drafts[0], "MAIL_MISSING");
		box.unparse(old);
		refusedAs(drafts[1], "MAIL_PROCESSING");
		// The hub stores it again, under a new id.
		box.resume();
		refusedAs(drafts[1], "MAIL_MISSING");
	});
});

describe("a chosen time", () => {
	it("is a full minute from one minute to thirty days ahead", () => {
		const draft = mail();
		for (const notBefore of [
			START - MINUTE,
			START,
			START + MINUTE + 1,
			START + 5 * MINUTE + 30_000,
			START + 30 * DAY + MINUTE,
		])
			refusedAs(draft, "SCHEDULE_TIME_INVALID", at(notBefore));
		for (const notBefore of [START + MINUTE, START + 30 * DAY]) waiting(ask(mail(), at(notBefore)));
		f.time.wall = START + 1;
		refusedAs(draft, "SCHEDULE_TIME_INVALID", at(START + MINUTE));
		waiting(ask(draft, at(START + 2 * MINUTE)));
	});
	it("doesn't exist while the clocks skip an hour", () => {
		const draft = mail();
		const skipped = [
			at(Date.UTC(2040, 2, 11, 8, 30), { localWallTime: "2040-03-11T02:30-06:00" }),
			at(Date.UTC(2040, 2, 11, 7, 30), { localWallTime: "2040-03-11T02:30-05:00" }),
		];
		for (const schedule of skipped) refusedAs(draft, "LOCAL_TIME_MISMATCH", schedule);
		const after = at(Date.UTC(2040, 2, 11, 8, 30));
		expect(after.localWallTime).toBe("2040-03-11T03:30-05:00");
		waiting(ask(draft, after));
	});
	it("has to be the instant that its local time says", () => {
		const draft = mail();
		const { notBefore, localWallTime } = SOON;
		for (const more of [
			{ localWallTime: renderLocalWallTime(notBefore + MINUTE, ZONE) },
			{ localWallTime: localWallTime.replace("-06:00", "-05:00") },
			{ zone: "Europe/Berlin" },
		])
			refusedAs(draft, "LOCAL_TIME_MISMATCH", at(notBefore, more));
	});
	it("needs a zone that the hub knows", () => {
		refusedAs(mail(), "SCHEDULING_UNAVAILABLE", at(SOON.notBefore, { zone: "Dytest/Nowhere" }));
	});
	it("is refused for the 101st scheduled send of an account", () => {
		const spare = mail();
		const old = waiting(ask(spare, at(START + 2 * MINUTE)));
		f.time.wall = old.expiresAt;
		const drafts = Array.from({ length: 99 }, () => mail());
		for (const draft of drafts) waiting(ask(draft, SOON));
		// The expired one still counts for the others, but not for its own draft.
		const last = mail();
		refusedAs(last, "SCHEDULE_LIMIT", SOON);
		waiting(ask(spare, SOON));
		refusedAs(last, "SCHEDULE_LIMIT", SOON);
		expect(items(last)).toEqual([]);
		waiting(ask(last));
		const other = openMailbox();
		waiting(ask(save(box.create(emailContent(), { accountId: other.account.id })), SOON));
	}, 60_000);
});

describe("the snapshot", () => {
	const facts = (draft: NativeRevision): NativeProposalFacts => {
		const known = f.native.store.write((tx) => set.providers.facts(tx, bindingOf(draft), draft));
		if (known === undefined) throw new Error("DYTEST facts unknown");
		return known;
	};
	const origin = () => ({ hub: f.native.identity.hid, epoch: 1, outbox: newId() });
	it("takes recipients, subject and text from the revision alone", () => {
		const draft = mail({ cc: ["copy@example.invalid"] });
		const known = facts(draft);
		const more = { to: ["other@example.invalid"], cc: [], bcc: ["x@example.invalid"], subject: "" };
		const snapshot = sendSnapshotFor(
			{ ...known, email: { ...known.email, ...more } as NativeProposalFacts["email"] },
			draft,
			NOW,
			origin(),
		);
		const { to, cc, bcc, subject, body } = draft.revision.content as Extract<
			DraftContent,
			{ channel: "email" }
		>;
		expect(snapshot).toMatchObject({ email: { to, cc, bcc, subject }, body: { text: body } });
	});
	it("refuses facts of another channel, without saying what they were", () => {
		const { email: _, ...none } = facts(mail());
		const chat = facts(room().reply("DYTEST"));
		for (const wrong of [none, chat])
			expect(() => sendSnapshotFor(wrong, mail(), NOW, origin())).toThrow(
				expect.objectContaining({ code: "PROPOSAL_STALE", message: "Native outbox unavailable" }),
			);
	});
});

// Last, because the restore leaves the first device behind.
it("replaces an item from before a restore, which nobody can approve any more", async () => {
	const draft = mail();
	const old = waiting(ask(draft, SOON));
	const { registry, store } = f.native;
	store.write((tx) => {
		tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [owner()]);
		advanceEpochForRestore(registry, tx);
	});
	({ peer } = await native.bootstrap(f.native));
	refusedAs(draft, "UNAVAILABLE");
	expect(await plugins.switchOn("email")).toBe(instances.email);
	const next = waiting(ask(draft));
	expect(next.snapshot.epoch).toBe(old.snapshot.epoch + 1);
	expect(items(draft)).toEqual([
		[old.id, "SUPERSEDED"],
		[next.id, "PENDING_APPROVAL"],
	]);
});

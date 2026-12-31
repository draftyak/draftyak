import { createHash } from "node:crypto";
import {
	copyFileSync,
	linkSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it } from "vitest";
import type { GmailMailbox } from "../../src/channels/gmail/body-index.ts";
import {
	GmailAccountPurge,
	type GmailAccountPurgeOptions,
} from "../../src/channels/gmail/local-purge.ts";
import { gmailAccountData } from "../../src/channels/gmail/local-purge-data.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { JobQueue } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	clearBackupLeftovers,
	createBackupFolder,
	removeBackupFolder,
} from "../../src/recovery/backup-leftover.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { NativeSyncCursors } from "../../src/sync/cursors.ts";
import { idOf, owner } from "../authz/native-fixture.ts";
import {
	approveItem,
	challengeItem,
	moveItem,
	proposeItem,
	readItem,
	spendItem,
} from "../outbox/account-items.ts";
import type { GoogleStep } from "./connection/google-fixture.ts";
import { canary, DAY, type EmailAccount, START } from "./lifecycle-fixture.ts";
import {
	accountTables,
	expectGone,
	filledAccount,
	GOOGLE_CLIENT,
	HOUR,
	leaveDeletedText,
	oneStep,
	type PurgeFixture,
	purgeFixture,
	rowsOf,
	tablesWith,
	withTails,
} from "./purge-fixture.ts";

const open: PurgeFixture[] = [];
afterEach(async () => {
	for (const f of open.splice(0)) await f.close();
});
async function fixture(options?: Parameters<typeof purgeFixture>[0]): Promise<PurgeFixture> {
	const f = await purgeFixture(options);
	open.push(f);
	return f;
}
const failure = (code: string, phase: string | null = null) =>
	expect.objectContaining({ name: "GmailPurgeError", code, phase });
const walBytes = (f: PurgeFixture): number => statSync(`${f.native.filename}-wal`).size;
const audited = (f: PurgeFixture, account: EmailAccount) =>
	f.life.store.read((sql) =>
		sql
			.all<{ action: string; refs: string }>(
				"SELECT action,refs FROM main.audit_events WHERE action LIKE 'gmail.%' AND json_extract(refs,'$.account')=? ORDER BY seq",
				[account.id],
			)
			.map(({ action, refs }) => ({ action, refs: JSON.parse(refs) as Record<string, string> })),
	);
const auditSeq = (f: PurgeFixture): number => f.life.count("audit_events");

it("ends everything first, then deletes every trace of the account and nothing else", async () => {
	const f = await fixture(),
		{ life, google } = f;
	const gone = await filledAccount(f),
		kept = await filledAccount(f),
		{ account, items } = gone,
		{ accessToken, refreshToken } = f.tokens.get(account.id) ?? {};
	for (const filled of [gone, kept]) leaveDeletedText(f, filled);
	life.advance(1_000);
	expect(life.revealed([...withTails(gone.texts), ...withTails(kept.texts)])).toEqual([
		...withTails(gone.texts),
		...withTails(kept.texts),
	]);
	expect(gone.words.map(life.found)).toEqual([1, 1]);
	expect(google.oauth.accessGrant(accessToken as string)).toBeDefined();
	expect(walBytes(f)).toBeGreaterThan(200_000);
	const others = rowsOf(f, kept.account);

	const begun = f.begin(account);
	expect(begun).toMatchObject({ accountId: account.id, reason: "owner", phase: "cancel" });
	const during: unknown[] = [];
	const done = await f.run(account, {
		work: {
			async stop(accountId: string): Promise<void> {
				// Nothing can be sent any more, and nothing was deleted or asked of Google yet.
				during.push(
					accountId,
					...Object.values(items).map((id) => readItem(f, id).state),
					life.count("content_messages", "account_id=?", [accountId]),
					google.requests.length,
				);
			},
		},
	});
	expect(during).toEqual([
		account.id,
		...["CANCELLED", "CANCELLED", "CANCELLED", "CANCELLED", "SENDING", "UNKNOWN"],
		2,
		0,
	]);
	const counts = {
		cancelled: 4,
		unsettled: 2,
		messages: 2,
		bodies: 3,
		drafts: 6,
		outbox: 6,
		unreadable: 0,
		credentials: 1,
		snapshots: 0,
	};
	expect(done).toEqual({
		accountId: account.id,
		purgeId: begun.purgeId,
		reason: "owner",
		phase: "done",
		revocation: "revoked",
		requestedAt: life.time.wall,
		retryAt: null,
		completedAt: life.time.wall,
		counts,
		backups: [],
		moreBackups: false,
	});
	expect(google.requests).toEqual([
		{
			path: "/revoke",
			method: "POST",
			body: `${new URLSearchParams({ token: `${refreshToken}` })}`,
		},
	]);
	expect(google.oauth.accessGrant(accessToken as string)).toBeUndefined();

	expectGone(f, account, gone.texts);
	expect(gone.words.map(life.found)).toEqual([0, 0]);
	// The log was emptied after the last deletion, so it only holds what the purge wrote about itself.
	expect(walBytes(f)).toBeLessThan(50_000);
	expect(f.exposed([...withTails(gone.texts), ...withTails(kept.texts)])).toEqual([]);

	expect(rowsOf(f, kept.account)).toEqual(others);
	expect(life.revealed(withTails(kept.texts))).toEqual(withTails(kept.texts));
	expect(kept.words.map(life.found)).toEqual([1, 1]);
	expect(readItem(f, kept.items.approved).state).toBe("APPROVED");
	expect(f.purge().state(kept.account.id)).toBeUndefined();

	const refs = { account: account.id, purge: begun.purgeId, user: account.userId },
		digest = createHash("sha256")
			.update(
				canonicalize({
					accountId: account.id,
					completedAt: life.time.wall,
					counts,
					purgeId: begun.purgeId,
					reason: "owner",
					requestedAt: life.time.wall,
					revocation: "revoked",
					userId: account.userId,
					v: 1,
				}),
			)
			.digest("hex"),
		written = audited(f, account),
		receipt = `${written[2]?.refs.receipt}`;
	expect(written).toEqual([
		{ action: "gmail.disconnect.started", refs },
		{ action: "gmail.grant.revoked", refs },
		{ action: "gmail.disconnect.completed", refs: { ...refs, receipt } },
	]);
	// The audit log names the counts by their digest: its first 128 bits, as an identifier.
	const bits = [...receipt].reduce(
		(sum, letter) => sum * 32n + BigInt("0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(letter)),
		0n,
	);
	expect(bits.toString(16).padStart(32, "0")).toBe(digest.slice(0, 32));

	const seq = auditSeq(f);
	life.advance(DAY);
	expect(await f.run(account)).toEqual(done);
	expect([auditSeq(f), google.requests.length, f.stopped]).toEqual([seq, 1, []]);
	expect(f.purge().due()).toEqual([]);
	// The account doesn't come back under its old name.
	expect(() => life.mailbox({ id: account.id })).toThrow();
}, 60_000);

it("shows what a disconnect ends and deletes without changing anything", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, items } = await filledAccount(f),
		seq = auditSeq(f);
	const { pending, approved, scheduled, retrying } = items;
	expect(f.purge().preview(account.id)).toEqual({
		account: life.ref(account),
		cancels: [
			{ outboxId: pending, state: "PENDING_APPROVAL" },
			{ outboxId: approved, state: "APPROVED" },
			{ outboxId: scheduled, state: "SCHEDULED" },
			{ outboxId: retrying, state: "RETRY_WAIT" },
		].sort((a, b) => (a.outboxId < b.outboxId ? -1 : 1)),
		moreCancels: false,
		counts: { messages: 2, bodies: 3, drafts: 6, outbox: 6, unreadable: 0, unsettled: 2 },
		backups: [],
		moreBackups: false,
	});
	expect(auditSeq(f)).toBe(seq);
	expect(f.purge().state(account.id)).toBeUndefined();

	f.begin(account);
	for (const id of [account.id, newId(), chatAccount(f)])
		expect(() => f.purge().preview(id)).toThrow(failure("GMAIL_DISCONNECT_REFUSED"));
	expect(() => f.purge().preview("not-an-id")).toThrow(failure("GMAIL_PURGE_FAILED"));
});
function chatAccount(f: PurgeFixture): string {
	const id = newId();
	f.life.database.write((scope) =>
		f.life.accounts.create(scope, {
			channel: "chat",
			id,
			userId: owner(f.native),
			alias: "dytest-chat",
			mode: "read_only",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: START,
			pluginInstanceId: newId(),
			teamId: "T0DYTEST01",
			selfUserId: "U0DYTEST01",
		}),
	);
	return id;
}

it("begins only for the account state the owner approved, once", async () => {
	const f = await fixture(),
		{ life } = f,
		account = await f.signedIn(),
		approved = life.ref(account),
		begin = (value: unknown) =>
			life.database.write((scope) => f.purge().beginInTransaction(scope, value as never));
	const seq = auditSeq(f),
		refused = failure("GMAIL_DISCONNECT_REFUSED");
	for (const wrong of [
		{ ...approved, generation: approved.generation + 1 },
		{ ...approved, ownerEpoch: approved.ownerEpoch + 1 },
		{ ...approved, pluginInstanceId: newId() },
		{ ...approved, mode: "read_only" },
		{ ...approved, accountId: newId() },
		{ ...approved, accountId: chatAccount(f) },
	])
		expect(() => begin(wrong)).toThrow(refused);
	let reads = 0;
	const { mode: _mode, ...rest } = approved;
	for (const hostile of [
		null,
		rest,
		{ ...approved, extra: 1 },
		new Proxy(approved, {}),
		Object.defineProperty({ ...rest }, "mode", { enumerable: true, get: () => reads++ }),
		{ ...approved, accountId: { toString: () => account.id } },
	])
		expect(() => begin(hostile)).toThrow(failure("GMAIL_PURGE_FAILED"));
	expect(reads).toBe(0);
	// Changed after the owner saw it.
	const renamed = life.change(account, { alias: "dytest-renamed" });
	expect(() => begin(approved)).toThrow(refused);
	expect(audited(f, account)).toEqual([]);
	expect(f.purge().state(account.id)).toBeUndefined();
	expect(auditSeq(f)).toBeGreaterThan(seq);

	const begun = begin(life.ref(renamed));
	expect(() => begin(life.ref(renamed))).toThrow(refused);
	expect(f.purge().state(account.id)).toEqual(begun);
	await expect(f.run({ ...account, id: newId() })).rejects.toEqual(refused);
});

it("goes on after a crash between any two steps and does each of them once", async () => {
	const f = await fixture({ timeoutMs: 2_000 }),
		{ life, google } = f,
		gone = await filledAccount(f),
		{ account } = gone,
		other = await f.signedIn({ alias: "dytest-other" }),
		word = canary();
	await life.mail(other, "kept", word);
	await f.restart();
	writeFileSync(path.join(f.snapshots, `pre-migration-core-${START}-${newId(START)}.db`), "DYTEST");
	f.begin(account);
	const phases = new Set<string>();
	let state = f.purge().state(account.id),
		crashes = 0;
	while (state?.phase !== "done") {
		expect(crashes++).toBeLessThan(80);
		phases.add(state?.phase as string);
		if (state?.phase === "revoke" && google.requests.length === 0) {
			// Google ended the grant, and the hub died before it could write that down.
			const stop = new AbortController();
			google.next("/revoke", { kind: "handled", run: () => stop.abort() });
			state = await f.run(account, {}, stop.signal);
			expect(state.phase).toBe("revoke");
		} else state = await oneStep(f, account);
		await f.restart();
	}
	expect(crashes).toBeGreaterThan(20);
	expect([...phases]).toEqual([
		"cancel",
		"stop",
		"revoke",
		"content",
		"records",
		"credentials",
		"retire",
		"compact",
	]);
	expect(state).toMatchObject({
		revocation: "revoked",
		counts: {
			cancelled: 4,
			unsettled: 2,
			messages: 2,
			bodies: 3,
			drafts: 6,
			outbox: 6,
			credentials: 1,
			snapshots: 1,
		},
	});
	expect(google.requests).toHaveLength(2);
	expect(audited(f, account).map((event) => event.action)).toEqual([
		"gmail.disconnect.started",
		"gmail.grant.revoked",
		"gmail.disconnect.completed",
	]);
	expectGone(f, account, gone.texts);
	expect(life.revealed([word])).toEqual([word]);
	expect(life.found(word)).toBe(1);
}, 120_000);

/** One message and one item that waits for its approval, for what doesn't need every table. */
async function small(
	f: PurgeFixture,
): Promise<{ account: EmailAccount; text: string; outboxId: string }> {
	const account = await f.signedIn({ address: `${canary()}@example.invalid` }),
		text = canary();
	await f.life.mail(account, "one", text);
	return { account, text, outboxId: proposeItem(f, account, { body: text }).id };
}

const TROUBLES = {
	busy: { kind: "reply", status: 503, body: '{"error":"temporarily_unavailable"}' },
	// It ended the grant, but the connection broke before it could say so.
	lost: { kind: "lost" },
	hang: { kind: "hang" },
} satisfies Record<string, GoogleStep>;
it.each(["down", "busy", "lost", "hang"] as const)(
	"deletes the mail at once and keeps asking Google (%s)",
	async (mode) => {
		const f = await fixture({ timeoutMs: 2_000 }),
			{ life, google } = f,
			{ account, text } = await small(f);
		const trouble = (): void => {
			if (mode === "down") google.down = true;
			else google.next("/revoke", TROUBLES[mode]);
		};
		f.begin(account);
		trouble();
		const waiting = await f.run(account);
		expect(waiting).toMatchObject({
			phase: "credentials",
			revocation: "pending",
			retryAt: life.time.wall + HOUR,
			completedAt: null,
			counts: { cancelled: 1, messages: 1, drafts: 1, outbox: 1, credentials: 0 },
		});
		expect(walBytes(f)).toBe(0);
		expect(life.revealed(withTails([text]))).toEqual([]);
		expect(life.count("credentials", "owner_id=? AND status='active'", [account.id])).toBe(1);
		expect(life.count("accounts", "id=? AND account_json IS NOT NULL", [account.id])).toBe(1);
		expect(audited(f, account).map((event) => event.action)).toEqual(["gmail.disconnect.started"]);

		// By itself the hub asks again in an hour, and after a restart; the owner may ask at any time.
		expect(f.purge().due()).toEqual([]);
		const asked = google.requests.length;
		life.advance(HOUR / 2);
		trouble();
		expect(await f.run(account)).toMatchObject({
			phase: "credentials",
			retryAt: life.time.wall + HOUR,
		});
		expect(google.requests.length).toBe(mode === "down" ? 0 : asked + 1);
		await f.restart();
		life.advance(HOUR - 1);
		expect(f.purge().due()).toEqual([]);
		life.advance(1);
		expect(f.purge().due()).toEqual([account.id]);
		google.down = false;
		const before = google.requests.length;
		expect(await f.run(account)).toMatchObject({
			phase: "done",
			revocation: "revoked",
			retryAt: null,
			counts: { credentials: 1 },
		});
		expect(google.requests.length).toBe(before + 1);
		expect(
			google.oauth.accessGrant(f.tokens.get(account.id)?.accessToken as string),
		).toBeUndefined();
		expectGone(f, account, [text]);
	},
);

it("gives up on Google after thirty days, and says that the grant was not confirmed", async () => {
	const f = await fixture({ timeoutMs: 2_000 }),
		{ life, google } = f,
		{ account, text } = await small(f);
	f.begin(account);
	google.down = true;
	await f.run(account);
	life.advance(30 * DAY - 1);
	expect(await f.run(account)).toMatchObject({ phase: "credentials", revocation: "pending" });
	life.advance(1);
	expect(await f.run(account)).toMatchObject({
		phase: "done",
		revocation: "unconfirmed",
		retryAt: null,
		counts: { credentials: 1 },
	});
	expectGone(f, account, [text]);
	expect(audited(f, account).map((event) => event.action)).toEqual([
		"gmail.disconnect.started",
		"gmail.grant.unconfirmed",
		"gmail.disconnect.completed",
	]);
});

/** Uses the stored token as a sync would, with an access token that has expired. */
async function useExpired(f: PurgeFixture, account: EmailAccount): Promise<string> {
	const { life } = f;
	life.advance(2 * HOUR);
	const reference = life.store.read(
		(sql) =>
			sql.get<{ id: string }>(
				"SELECT credential_ref AS id FROM main.gmail_credentials WHERE account_id=?",
				[account.id],
			)?.id,
	) as string;
	return f.google.run(() =>
		f.vault.withCredential(
			reference,
			{ ownerKind: "account", ownerId: account.id, kind: "gmail-oauth" },
			{ requestClass: "read", refresh: f.clients.refresh },
			(value) => (value.kind === "gmail-oauth" ? value.accessToken : ""),
		),
	);
}

it("ends a grant whose access token has expired without asking for a new one", async () => {
	const f = await fixture(),
		{ account } = await small(f);
	f.life.advance(2 * HOUR);
	f.begin(account);
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "revoked" });
	expect(f.google.requests.map((request) => request.path)).toEqual(["/revoke"]);
});

const UNKNOWN_TOKEN: GoogleStep = {
	kind: "reply",
	status: 400,
	body: '{"error":"invalid_token"}',
};
it.each([
	["ends the grant", undefined, "revoked"],
	["takes Google's word if it does not know the token", UNKNOWN_TOKEN, "revoked"],
] as const)(
	"asks with the token of a refresh that was cut off, and %s",
	async (_, answer, revocation) => {
		const f = await fixture(),
			{ google } = f,
			{ account } = await small(f);
		// The stored token stays in use, so if Google does not know it, the grant has ended.
		google.next("/token", { kind: "lost" });
		await expect(useExpired(f, account)).rejects.toThrow();
		google.requests.splice(0);
		if (answer) google.next("/revoke", answer);
		f.begin(account);
		expect(await f.run(account)).toMatchObject({
			phase: "done",
			revocation,
			counts: { credentials: 1 },
		});
		expect(google.requests).toMatchObject([
			{ body: `token=${encodeURIComponent(`${f.tokens.get(account.id)?.refreshToken}`)}` },
		]);
		expectGone(f, account, []);
	},
);

const stored = (f: PurgeFixture, account: EmailAccount) =>
	f.life.database.write((scope) => f.life.accounts.get(scope, account.userId, account.id));
/** Google refuses the grant, and the hub's next look at its accounts sees that. */
async function lost(f: PurgeFixture, account: EmailAccount): Promise<number> {
	const { generation } = f.life.ref(account);
	f.google.oauth.revoke(f.tokens.get(account.id)?.refreshToken as string);
	await expect(useExpired(f, account)).rejects.toThrow();
	f.google.requests.splice(0);
	const deletionDeadline = f.time.wall + 30 * DAY;
	// The same generation: the stored mail stays this account's, and is shown until the deadline.
	expect(stored(f, account)).toEqual({
		account: { ...account, status: "credential_lost", deletionDeadline },
		generation,
	});
	expect(f.purge().due()).toEqual([]);
	return deletionDeadline;
}

it("voids the unsent mail of an account that Google refused, and keeps everything else", async () => {
	const f = await fixture(),
		{ life } = f,
		gone = await filledAccount(f),
		other = await filledAccount(f),
		{ account, items } = gone,
		rows = rowsOf(f, account),
		others = rowsOf(f, other.account),
		states = ({ items }: typeof gone) => Object.values(items).map((id) => readItem(f, id).state),
		untouched = states(other);
	await lost(f, account);
	// The write that marked the account did this: after a new sign-in its approvals would count again.
	expect(states(gone)).toEqual([...Array(4).fill("NEEDS_REAPPROVAL"), "SENDING", "UNKNOWN"]);
	expect(readItem(f, items.scheduled)).toMatchObject({ stateReason: "credential_lost" });
	expect(states(other)).toEqual(untouched);
	// Each change of the account and of an item left its notice.
	expect({ ...rowsOf(f, account), events: 0 }).toEqual({ ...rows, events: 0 });
	expect(rowsOf(f, other.account)).toEqual(others);
	expect(gone.words.map(life.found)).toEqual([1, 1]);

	const seq = auditSeq(f);
	expect(f.purge().due()).toEqual([]);
	await f.purge().withdraw(new AbortController().signal);
	expect(auditSeq(f)).toBe(seq);
	expect(f.purge().preview(account.id)).toMatchObject({ cancels: [], counts: { unsettled: 2 } });
});

/** 35 items, of which the second one no longer fits its seal. */
async function damaged(f: PurgeFixture) {
	const account = await f.signedIn(),
		items = Array.from({ length: 35 }, () => proposeItem(f, account).id).sort(),
		[broken] = items.splice(1, 1) as [string];
	f.life.store.write((sql) =>
		sql.run("UPDATE main.outbox SET mac=? WHERE id=?", ["0".repeat(64), broken]),
	);
	const left = (): number => f.life.count("outbox", "id=? AND state='PENDING_APPROVAL'", [broken]);
	return { account, items, left };
}
it("marks a refused account and ends its other mail although one item is damaged", async () => {
	const f = await fixture(),
		{ account, items, left } = await damaged(f),
		withdraw = () => f.purge().withdraw(new AbortController().signal);
	await lost(f, account);
	await expect(withdraw()).rejects.toEqual(failure("GMAIL_PURGE_FAILED"));
	for (const id of items) expect(readItem(f, id).state).toBe("NEEDS_REAPPROVAL");
	expect(left()).toBe(1);
	const seq = auditSeq(f);
	await expect(withdraw()).rejects.toEqual(failure("GMAIL_PURGE_FAILED"));
	expect(auditSeq(f)).toBe(seq);
});
it("disconnects an account although one of its items is damaged", async () => {
	const f = await fixture(),
		{ account, items, left } = await damaged(f);
	f.begin(account);
	const states = new Set<string>();
	expect(
		await f.run(account, {
			work: {
				async stop(): Promise<void> {
					for (const id of items) states.add(readItem(f, id).state);
					states.add(`left ${left()}`);
				},
			},
		}),
	).toMatchObject({ phase: "done", counts: { cancelled: 34, unsettled: 1, outbox: 35 } });
	expect([...states]).toEqual(["CANCELLED", "left 1"]);
	expectGone(f, account, []);
});

it("counts what nobody can read or assign, and disconnects every account all the same", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, text } = await small(f),
		other = await small(f),
		draft = readItem(f, other.outboxId).binding.draftId,
		attempt = newId(),
		left = (): number[] =>
			["native_drafts", "native_send_attempts"].map((name) => life.count(name));
	life.store.write((sql) => {
		sql.run("UPDATE main.native_drafts SET payload='{\"draft\":' WHERE id=?", [draft]);
		// The item this was sent for is gone.
		sql.run(
			"INSERT INTO main.native_send_attempts VALUES(?,?,?,'{\"accountId\":null}',x'00','UNKNOWN',0,1,?)",
			[attempt, newId(), newId(), "a".repeat(64)],
		);
	});
	expect(f.purge().preview(account.id)).toMatchObject({ counts: { drafts: 1, unreadable: 2 } });
	f.begin(account);
	expect(await f.run(account)).toMatchObject({
		phase: "done",
		counts: { cancelled: 1, unsettled: 0, drafts: 1, outbox: 1, unreadable: 2 },
	});
	expectGone(f, account, [text]);
	expect(left()).toEqual([1, 1]);

	// Its own account can't be told either. An item whose draft can't be read isn't sent any more.
	f.begin(other.account);
	expect(await f.run(other.account)).toMatchObject({
		phase: "done",
		counts: { cancelled: 0, unsettled: 1, drafts: 0, outbox: 1, unreadable: 2 },
	});
	expect(Object.keys(rowsOf(f, other.account)).sort()).toEqual([
		"events",
		"gmail_disconnects",
		"jobs",
	]);
	expect(left()).toEqual([1, 1]);
});

it("cancels the unsent mail of a read-only account, whatever is wrong with another one", async () => {
	const f = await fixture(),
		{ life } = f,
		{ signal } = new AbortController(),
		[broken, account, active] = [await f.signedIn(), await f.signedIn(), await f.signedIn()].sort(
			(a, b) => (a.id < b.id ? -1 : 1),
		) as [EmailAccount, EmailAccount, EmailAccount],
		damaged = proposeItem(f, broken).id,
		items = Array.from({ length: 33 }, () => proposeItem(f, account).id),
		kept = proposeItem(f, active).id;
	life.change(broken, { mode: "read_only" });
	life.change(account, { mode: "read_only" });
	life.store.write((sql) =>
		sql.run("UPDATE main.outbox SET mac=? WHERE id=?", ["0".repeat(64), damaged]),
	);
	await f.purge().withdraw(AbortSignal.abort());
	for (const id of items) expect(readItem(f, id).state).toBe("PENDING_APPROVAL");
	await expect(f.purge().withdraw(signal)).rejects.toEqual(failure("GMAIL_PURGE_FAILED"));
	for (const id of items) expect(readItem(f, id).state).toBe("CANCELLED");
	expect(readItem(f, kept).state).toBe("PENDING_APPROVAL");
});

it("shows a deadline that passed while the hub was off before it deletes anything", async () => {
	const f = await fixture(),
		{ account, text } = await small(f);
	const deletionDeadline = f.time.wall + 30 * DAY;
	// The refusal is on record, and the account does not say so yet.
	f.life.store.write((sql) =>
		sql.run("UPDATE main.gmail_credentials SET invalid_at=?,delete_at=? WHERE account_id=?", [
			f.time.wall,
			deletionDeadline,
			account.id,
		]),
	);
	await f.restart();
	f.life.advance(40 * DAY);
	expect(f.purge().due()).toEqual([]);
	expect(stored(f, account)?.account).toMatchObject({
		status: "credential_lost",
		deletionDeadline,
	});
	expect(f.life.found(text)).toBe(1);
	expect(f.purge().due()).toEqual([account.id]);
});

it("deletes an account that was not reconnected before its deadline", async () => {
	const f = await fixture(),
		{ account, text } = await small(f),
		deadline = await lost(f, account);
	f.time.wall = deadline - 1;
	expect(f.purge().due()).toEqual([]);
	expect(f.purge().state(account.id)).toBeUndefined();
	await expect(f.run(account)).rejects.toEqual(failure("GMAIL_DISCONNECT_REFUSED"));
	f.time.wall = deadline;
	expect(f.purge().due()).toEqual([account.id]);
	expect(f.purge().state(account.id)).toMatchObject({ reason: "deadline", phase: "cancel" });
	expect(f.purge().due()).toEqual([account.id]);
	expect(await f.run(account)).toMatchObject({
		reason: "deadline",
		phase: "done",
		revocation: "revoked",
		counts: { cancelled: 0, messages: 1, outbox: 1, credentials: 1 },
	});
	// Google had ended the grant itself.
	expect(f.google.requests).toEqual([]);
	expectGone(f, account, [text]);
	expect(f.purge().due()).toEqual([]);
});

it("waits for the deadline of an account that has no credential left either", async () => {
	const f = await fixture(),
		{ life } = f,
		account = life.change(life.mailbox(), {
			status: "credential_lost",
			deletionDeadline: START + DAY,
		});
	life.advance(DAY - 1);
	expect(f.purge().due()).toEqual([]);
	life.advance(1);
	expect(f.purge().due()).toEqual([account.id]);
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "unconfirmed" });
	expectGone(f, account, []);
});

it("leaves an account alone that was reconnected, also before its state says so", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, text } = await small(f),
		deadline = await lost(f, account),
		tokens = await f.google.signIn(GOOGLE_CLIENT);
	f.connections.write((scope) =>
		f.clients.credentials.replaceInTransaction(scope, account.id, {
			kind: "gmail-oauth",
			...tokens,
			expiresAt: life.time.wall + HOUR,
		}),
	);
	f.time.wall = deadline + DAY;
	expect(f.purge().due()).toEqual([]);
	expect(f.purge().state(account.id)).toBeUndefined();
	life.change(account, {});
	expect(f.purge().due()).toEqual([]);
	expect(life.found(text)).toBe(1);
	expect(audited(f, account)).toEqual([]);
});

it("deletes and revokes nothing until the account's work has stopped", async () => {
	const f = await fixture(),
		{ life, google } = f,
		{ account, text } = await small(f);
	f.begin(account);
	const untouched = (): void => {
		expect(f.purge().state(account.id)).toMatchObject({ phase: "stop", revocation: "pending" });
		expect(google.requests).toEqual([]);
		expect(life.found(text)).toBe(1);
		expect(life.count("outbox", "state='CANCELLED'")).toBe(1);
	};
	for (const stop of [
		async () => {
			throw new Error(`DYTEST ${text}`);
		},
		() => {
			throw new Error(`DYTEST ${text}`);
		},
	]) {
		const error = await f.run(account, { work: { stop } }).catch((caught: unknown) => caught);
		expect(error).toEqual(failure("GMAIL_PURGE_FAILED", "stop"));
		expect(`${(error as Error).stack} ${(error as Error).cause}`).not.toContain(text);
		untouched();
	}
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 20);
	const cut = await f.run(
		account,
		{
			work: {
				// It hangs, and once it was told to give up it fails late.
				stop: (_accountId, signal) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener("abort", () =>
							setTimeout(() => reject(new Error(`DYTEST ${text}`)), 10),
						);
					}),
			},
		},
		stop.signal,
	);
	expect(cut.phase).toBe("stop");
	untouched();
	expect(await f.run(account)).toMatchObject({ phase: "done" });
	expect(f.stopped).toEqual([account.id]);
	expectGone(f, account, [text]);
});

it("cancels a send that failed while the account's work was stopping", async () => {
	const f = await fixture(),
		{ account, text, outboxId } = await small(f),
		sending = spendItem(f, await approveItem(f, outboxId), "SENDING");
	f.begin(account);
	const states: unknown[] = [];
	const done = await f.run(account, {
		work: {
			async stop(): Promise<void> {
				states.push(readItem(f, outboxId).state);
				moveItem(f, sending, "RETRY_WAIT");
			},
		},
		data: [
			{
				purge: (sql) => {
					states.push(sql.get("SELECT state FROM main.outbox WHERE id=?", [outboxId]));
					return false;
				},
			},
			...gmailAccountData(f.clients),
		],
	});
	expect(states.slice(0, 2)).toEqual(["SENDING", { state: "CANCELLED" }]);
	expect(done).toMatchObject({ phase: "done", counts: { cancelled: 1, unsettled: 0, outbox: 1 } });
	expectGone(f, account, [text]);
});

it("gets past any number of items that a send may have delivered", async () => {
	const f = await fixture(),
		{ life } = f,
		account = await f.signedIn(),
		items = Array.from({ length: 35 }, () => proposeItem(f, account).id).sort(),
		ids = items.slice(0, 33);
	life.store.write((sql) => {
		for (const outbox of ids)
			f.native.audit.append(sql, {
				id: newId(),
				at: life.time.wall,
				action: "send.sending",
				actor: { kind: "hub", id: null },
				refs: { outbox },
			});
	});
	f.begin(account);
	const states: Record<string, number> = {};
	expect(
		await f.run(account, {
			work: {
				async stop(): Promise<void> {
					for (const id of items) {
						const { state } = readItem(f, id);
						states[state] = (states[state] ?? 0) + 1;
					}
				},
			},
		}),
	).toMatchObject({
		phase: "done",
		counts: { cancelled: 2, unsettled: 33, outbox: 35, drafts: 35 },
	});
	expect(states).toEqual({ PENDING_APPROVAL: 33, CANCELLED: 2 });
	expectGone(f, account, []);
});

it("takes nothing in from work that was under way when the account was disconnected", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, outboxId } = await small(f),
		answer = challengeItem(f, outboxId),
		ref = life.ref(account),
		lease = life.lease(account),
		late = canary(),
		held = Promise.withResolvers<void>(),
		body = life.rawObject(account, Buffer.from(late), held.promise);
	body.catch(() => {});
	const cursors = new NativeSyncCursors(
		life.database,
		life.metadata,
		life.registry,
		life.jobs,
		life.accounts,
		life.clock,
	);
	const attempts = {
		page: () =>
			life.database.write((scope) => {
				const at = life.metadata.checkpoint(scope, ref);
				life.metadata.applyPage(scope, lease, {
					...ref,
					expectedCursor: at.cursor,
					expectedRevision: at.revision,
					cursor: `${late}-cursor`,
					changes: [
						{
							kind: "email.message",
							providerId: late,
							threadId: late,
							internalDate: life.time.wall,
							labelIds: ["INBOX"],
							sizeBytes: 1,
						},
					],
				});
			}),
		body: () => life.database.write((scope) => life.raw.begin(scope, ref)),
		approval: () => challengeItem(f, outboxId),
		// Every other part of syncing asks this first, the eviction of old bodies too.
		sync: () => life.database.write((scope) => cursors.current(scope, ref)),
	};
	f.begin(account);
	const refused = (): void => {
		for (const attempt of Object.values(attempts)) expect(attempt).toThrow();
	};
	refused();
	expect(() => proposeItem(f, account, { body: late })).toThrow();
	held.resolve();
	await expect(body).rejects.toThrow();
	await expect(answer()).rejects.toThrow();
	expect(readItem(f, outboxId).state).toBe("PENDING_APPROVAL");
	expect(await f.run(account)).toMatchObject({
		phase: "done",
		counts: { cancelled: 1, unsettled: 0, messages: 1, bodies: 1 },
	});
	refused();
	expectGone(f, account, [late]);
	await expect(answer()).rejects.toThrow();
	expect(() => proposeItem(f, account)).toThrow();
});

it("purges one account at a time", async () => {
	const f = await fixture(),
		first = await small(f),
		second = await small(f),
		held = Promise.withResolvers<void>();
	f.begin(first.account);
	f.begin(second.account);
	expect(f.purge().due()).toEqual([first.account.id, second.account.id].sort());
	const running = f.run(first.account, { work: { stop: () => held.promise } });
	for (const { account } of [first, second])
		await expect(f.run(account)).rejects.toEqual(failure("GMAIL_PURGE_BUSY"));
	held.resolve();
	expect((await running).phase).toBe("done");
	expect(f.purge().due()).toEqual([second.account.id]);
	expect(f.life.revealed([first.text, second.text])).toEqual([second.text]);
	expect((await f.run(second.account)).phase).toBe("done");
	expectGone(f, second.account, [first.text, second.text]);
});

it("claims nothing is gone while a table it does not know still has rows of the account", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, text } = await small(f),
		directory = path.join(f.native.dir, "later");
	mkdirSync(directory);
	writeFileSync(
		path.join(directory, "0001_later.sql"),
		"CREATE TABLE later_contacts(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, note TEXT NOT NULL) STRICT;",
	);
	await f.restart({ later: directory });
	await life.store.migrate("later");
	// The upgrade kept a copy of the whole database as it was.
	const [copy] = readdirSync(f.snapshots);
	expect(life.revealed([text], path.join(f.snapshots, `${copy}`))).toEqual([text]);
	const note = canary(),
		other = await f.signedIn({ alias: "dytest-other" });
	life.store.write((sql) => {
		for (const id of [account.id, account.id, account.id, other.id])
			sql.run("INSERT INTO main.later_contacts VALUES(?,?,?)", [newId(), id, note]);
	});
	f.begin(account);
	for (let attempt = 0; attempt < 2; attempt++) {
		await expect(f.run(account)).rejects.toEqual(failure("GMAIL_PURGE_INCOMPLETE", "content"));
		expect(f.purge().state(account.id)).toMatchObject({ phase: "content", completedAt: null });
		expect(life.count("later_contacts", "account_id=?", [account.id])).toBe(3);
	}
	expect(f.purge().due()).toEqual([account.id]);
	expect(readdirSync(f.snapshots)).toEqual([copy]);

	let steps = 0;
	const contacts = {
		purge: (sql: SqlTransaction, mailbox: GmailMailbox): boolean => {
			steps++;
			return (
				sql.run(
					"DELETE FROM main.later_contacts WHERE rowid IN (SELECT rowid FROM main.later_contacts WHERE account_id=? LIMIT 1)",
					[mailbox.accountId],
				).changes > 0
			);
		},
	};
	for (const answer of [undefined, 1, Promise.resolve(false)])
		await expect(
			f.run(account, { data: [{ purge: () => answer as unknown as boolean }] }),
		).rejects.toEqual(failure("GMAIL_PURGE_FAILED", "records"));
	expect(await f.run(account, { data: [...gmailAccountData(f.clients), contacts] })).toMatchObject({
		phase: "done",
		counts: { cancelled: 1, messages: 1, drafts: 1, outbox: 1, credentials: 1, snapshots: 1 },
	});
	expect(steps).toBe(4);
	expect(readdirSync(f.snapshots)).toEqual([]);
	expect(life.count("later_contacts")).toBe(1);
	expect(audited(f, account)).toHaveLength(3);
	expectGone(f, account, [text]);
});

/** What a backup leaves in the hub's folder if the hub stops before it ends. */
function leftover(f: PurgeFixture): { folder: string; copy: string } {
	const folder = ".backup-image-a1B2c3",
		copy = path.join(f.native.dir, folder, "image.db");
	f.life.store.checkpoint();
	mkdirSync(path.dirname(copy), { mode: 0o700 });
	copyFileSync(f.native.filename, copy);
	return { folder, copy };
}
it("isn't done while an interrupted backup's copy is left in the hub's folder", async () => {
	const f = await fixture(),
		{ life } = f,
		{ account, text } = await small(f),
		{ folder, copy } = leftover(f),
		second = path.join(f.native.dir, "second-name");
	expect(life.revealed([text], copy)).toEqual([text]);
	linkSync(copy, second);
	f.begin(account);
	const refused = failure("GMAIL_PURGE_FAILED", "compact");
	for (const options of [{}, {}, { folder: path.join(f.native.dir, "absent") }]) {
		await expect(f.run(account, options)).rejects.toEqual(refused);
		expect(f.purge().state(account.id)).toMatchObject({ phase: "compact", completedAt: null });
	}
	expect(f.purge().due()).toEqual([account.id]);
	rmSync(second);
	expect(life.revealed([text], copy)).toEqual([text]);
	expect(await f.run(account)).toMatchObject({ phase: "done" });
	expect(readdirSync(f.native.dir)).not.toContain(folder);
	expect(audited(f, account)).toHaveLength(3);
	expectGone(f, account, [text]);
});
it("waits for a running backup, which may have copied the account", async () => {
	const f = await fixture(),
		{ account, text } = await small(f),
		{ folder } = leftover(f),
		running = createBackupFolder(f.native.dir),
		copy = path.join(running, "image.db");
	copyFileSync(f.native.filename, copy);
	f.begin(account);
	f.google.down = true;
	expect(await f.run(account)).toMatchObject({ phase: "credentials" });
	expect(readdirSync(f.native.dir)).not.toContain(folder);
	f.google.down = false;
	for (let attempt = 0; attempt < 2; attempt++) {
		await expect(f.run(account)).rejects.toEqual(failure("GMAIL_PURGE_BUSY", "compact"));
		expect(f.purge().state(account.id)).toMatchObject({ phase: "compact", completedAt: null });
	}
	expect(f.life.revealed([text], copy)).toEqual([text]);
	expect(f.purge().due()).toEqual([account.id]);
	for (const name of readdirSync(running)) rmSync(path.join(running, name));
	removeBackupFolder(running);
	expect(await f.run(account)).toMatchObject({ phase: "done" });
	expect(clearBackupLeftovers(f.native.dir)).toBe(true);
	expectGone(f, account, [text]);
});

it("names the backups that may still hold the account", async () => {
	const f = await fixture(),
		{ life } = f,
		backup = (at: number): { operationId: string; at: number } => {
			const operationId = newId();
			life.store.write((sql) =>
				f.native.audit.append(sql, {
					id: newId(),
					at,
					action: "admin.data_backup.applied",
					actor: { kind: "device", id: idOf(f.device) },
					refs: { operation: operationId },
				}),
			);
			return { operationId, at };
		};
	backup(START);
	const account = await f.signedIn(),
		first = backup(START + 5),
		// Made while the clock was set back to before the account was added.
		second = backup(START - DAY);
	expect(f.purge().preview(account.id)).toMatchObject({
		backups: [second, first],
		moreBackups: false,
	});
	f.begin(account);
	const third = backup(START);
	const done = await f.run(account);
	expect(done).toMatchObject({ backups: [third, second, first], moreBackups: false });
	// Made after everything was gone.
	backup(START);
	expect(f.purge().state(account.id)).toEqual(done);

	const later = await f.signedIn(),
		made = Array.from({ length: 201 }, (_, at) => backup(START + at));
	expect(f.purge().preview(later.id)).toMatchObject({
		backups: made.reverse().slice(0, 200),
		moreBackups: true,
	});
});

/** Runs the purge until it gets to this phase. */
async function runTo(f: PurgeFixture, account: EmailAccount, phase: string): Promise<void> {
	const stop = new AbortController(),
		watch = (): void => {
			if (f.purge().state(account.id)?.phase === phase) stop.abort();
			else setImmediate(watch);
		};
	watch();
	expect(await f.run(account, {}, stop.signal)).toMatchObject({ phase });
}
it("finishes after the owner's devices were reset", async () => {
	const f = await fixture(),
		{ account, text } = await small(f);
	f.begin(account);
	await runTo(f, account, "content");
	f.life.newEpoch();
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "revoked" });
	expectGone(f, account, [text]);
});

/** What a purge leaves of the tables that have to do with accounts, and why. */
const LEFT: Readonly<Record<string, string>> = {
	chatcontent_channels: "holds Slack only",
	chatcontent_checkpoints: "holds Slack only",
	chatcontent_message_tokens: "holds Slack only",
	chatcontent_messages: "holds Slack only",
	chatcontent_threads: "holds Slack only",
	events: "tells open windows by identifiers what changed, and forgets that by its age",
	gmail_disconnects: "is the record of the purge",
	jobs: "keeps finished work by its identifiers",
};
it("knows every table of the hub that can hold a part of an account", async () => {
	const f = await fixture(),
		filled = await filledAccount(f),
		{ account, texts } = filled,
		tables = accountTables(f),
		used = (): string[] => tables.filter((table) => f.life.count(table) > 0);
	leaveDeletedText(f, filled);
	// A new table belongs into filledAccount and into the purge, or up there with a reason.
	expect(tables).toEqual(expect.arrayContaining(["outbox", "rawcontent_chunks"]));
	expect(tables.filter((table) => !(table in LEFT) && !used().includes(table))).toEqual([]);
	expect(Object.keys(LEFT).filter((table) => !tables.includes(table))).toEqual([]);
	const named = tablesWith(f, account.id);
	for (const table of ["credentials", "native_drafts", "pending_admin_operations"])
		expect(named).toContain(table);
	f.begin(account);
	expect(await f.run(account)).toMatchObject({ phase: "done" });
	expect(used()).toEqual(["events", "gmail_disconnects", "jobs"]);
	// Wherever else its name stood, only the retired number and the audit log keep it.
	expect(tablesWith(f, account.id)).toEqual([
		"accounts",
		"audit_events",
		"events",
		"gmail_disconnects",
		"jobs",
	]);
	expectGone(f, account, texts);
});

it("is made only of this hub's own services", async () => {
	const f = await fixture(),
		{ life } = f,
		services: GmailAccountPurgeOptions = {
			folder: f.native.dir,
			store: life.store,
			database: life.database,
			accounts: life.accounts,
			registry: life.registry,
			jobs: life.jobs,
			metadata: life.metadata,
			outbox: f.target,
			vault: f.vault,
			credentials: f.clients.credentials,
			audit: f.native.audit,
			clock: life.clock,
			work: { stop: async () => {} },
			data: gmailAccountData(f.clients),
		},
		{ folder: _folder, ...homeless } = services,
		{ work: _work, ...workless } = services,
		{ data: _data, ...forgetful } = services;
	expect(new GmailAccountPurge(services).due()).toEqual([]);
	for (const options of [
		null,
		{},
		homeless,
		workless,
		forgetful,
		new Proxy(services, {}),
		{ ...services, extra: true },
		{ ...services, folder: path.basename(f.native.dir) },
		{ ...services, folder: [f.native.dir] },
		{ ...services, data: new Proxy([], {}) },
		{ ...services, data: {} },
		Object.defineProperty({ ...services }, "store", { enumerable: true, get: () => life.store }),
		{ ...services, jobs: new JobQueue(new WorkDatabase(life.store), life.events, life.clock) },
	])
		expect(() => new GmailAccountPurge(options as GmailAccountPurgeOptions)).toThrow(
			failure("GMAIL_PURGE_FAILED"),
		);
});

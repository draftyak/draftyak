import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { lstat, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ParsedMail, parseMail } from "@draftyak/content";
import type { Account } from "@draftyak/protocol/entities/account";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { BlobRef, NormalizedChange } from "@draftyak/protocol/normalized-change";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DraftBinding, DraftCreation } from "../../src/drafts/revisions.ts";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import type { NativeParsedRecord } from "../../src/sync/parsed.ts";
import type { AuditRow } from "../audit/segment-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeAccounts },
	{ NativeDraftRevisions },
	{ NativeReplySourceStore, ReplySourceError, REPLY_SOURCE_NAMESPACE, REPLY_SOURCE_MIGRATIONS },
	{ EventLog },
	{ WorkDatabase },
	{ JobQueue },
	{ newId },
	{ HUB_NAMESPACES },
	{ CONTENT_MIGRATIONS, NativeMetadataStore },
	{ RAW_CONTENT_MIGRATIONS, NativeRawStore },
	{ NativeParsedStore },
	{ createJsonMemberDecoder, writeJsonMember },
	{ openEncrypted },
	{ bootstrap, closeFixture, fixture: nativeFixture, owner },
	{ nativeBinding },
] = await Promise.all([
	import("../../src/accounts/records.ts"),
	import("../../src/drafts/revisions.ts"),
	import("../../src/drafts/reply-source.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/sync/apply.ts"),
	import("../../src/sync/raw-store.ts"),
	import("../../src/sync/parsed.ts"),
	import("../../src/plugins/broker/blob/index.ts"),
	import("../../src/store/open.ts"),
	import("../authz/native-fixture.ts"),
	import("../store/helpers.ts"),
]);

type NativeFixture = Awaited<ReturnType<typeof nativeFixture>>;
type EmailAccount = Extract<Account, { channel: "email" }>;
interface OwnedFixture {
	native: NativeFixture;
	revisions?: InstanceType<typeof NativeDraftRevisions>;
	replies?: InstanceType<typeof NativeReplySourceStore>;
	closed?: boolean;
}
interface Fixture {
	native: NativeFixture;
	store: NativeFixture["store"];
	database: InstanceType<typeof WorkDatabase>;
	accounts: InstanceType<typeof NativeAccounts>;
	jobs: InstanceType<typeof JobQueue>;
	metadata: InstanceType<typeof NativeMetadataStore>;
	raw: InstanceType<typeof NativeRawStore>;
	parsed: InstanceType<typeof NativeParsedStore>;
	revisions: InstanceType<typeof NativeDraftRevisions>;
	replies: InstanceType<typeof NativeReplySourceStore>;
	account: EmailAccount;
	ref(overrides?: Partial<MetadataAccountRef>): MetadataAccountRef;
	apply(changes: readonly NormalizedChange[]): void;
	seed(body?: string, messageId?: string, threadId?: string): Promise<NativeParsedRecord>;
	extract(messageId: string, blob: BlobRef, mail: ParsedMail): NativeParsedRecord;
}
interface Link {
	payload: string;
	mac: string;
}
const owned: OwnedFixture[] = [];
interface OwnedMigration {
	directory: string;
	parent: string;
	dev?: bigint;
	ino?: bigint;
	removed?: boolean;
	pendingSetup?: boolean;
}
const ownedMigrations: OwnedMigration[] = [];

async function failureMigration(trigger: string): Promise<OwnedMigration> {
	const parent = await realpath(tmpdir());
	const directory = await mkdtemp(path.join(parent, "dytest-reply-migration-"));
	const custody: OwnedMigration = {
		directory: path.resolve(directory),
		parent: path.resolve(parent),
	};
	ownedMigrations.push(custody);
	const stat = await lstat(directory, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink())
		throw new Error("DYTEST reply migration directory unavailable");
	custody.dev = stat.dev;
	custody.ino = stat.ino;
	await writeFile(
		path.join(directory, "0001_insert_failure.sql"),
		`CREATE TRIGGER dytest_reply_insert_fail ${trigger}; END;\n`,
		{ flag: "wx" },
	);
	return custody;
}

async function removeMigration(custody: OwnedMigration): Promise<void> {
	const directory = path.resolve(custody.directory);
	if (
		path.dirname(directory).toLowerCase() !== custody.parent.toLowerCase() ||
		!path.basename(directory).startsWith("dytest-reply-migration-")
	)
		throw new Error("DYTEST reply migration cleanup path refused");
	const stat = await lstat(directory, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.isSymbolicLink() ||
		stat.dev !== custody.dev ||
		stat.ino !== custody.ino ||
		(await realpath(directory)).toLowerCase() !== directory.toLowerCase()
	)
		throw new Error("DYTEST reply migration cleanup identity refused");
	const sql = path.join(directory, "0001_insert_failure.sql");
	try {
		const file = await lstat(sql);
		if (!file.isFile() || file.isSymbolicLink())
			throw new Error("DYTEST reply migration cleanup file refused");
		await unlink(sql);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await rmdir(directory);
	custody.removed = true;
}

beforeEach(() => {
	if (owned.length || ownedMigrations.length)
		throw new Error("DYTEST unresolved reply fixture cleanup");
});
afterEach(async () => {
	const errors: unknown[] = [];
	for (const fixture of [...owned].reverse()) {
		if (fixture.closed) continue;
		try {
			fixture.replies?.destroy();
		} catch (error) {
			errors.push(error);
		}
		try {
			fixture.revisions?.destroy();
		} catch (error) {
			errors.push(error);
		}
		try {
			await closeFixture(fixture.native);
			fixture.closed = true;
		} catch (error) {
			errors.push(error);
		}
	}
	if (owned.every((fixture) => fixture.closed)) {
		for (const migration of [...ownedMigrations].reverse()) {
			if (migration.removed) continue;
			if (migration.pendingSetup) {
				errors.push(new Error("DYTEST unresolved native reply migration setup"));
				continue;
			}
			try {
				await removeMigration(migration);
			} catch (error) {
				errors.push(error);
			}
		}
	}
	if (errors.length) throw new AggregateError(errors, "DYTEST reply fixture cleanup failed");
	owned.length = 0;
	ownedMigrations.length = 0;
});

async function fixture(failingTrigger?: string): Promise<Fixture> {
	const failing = failingTrigger ? await failureMigration(failingTrigger) : undefined;
	if (failing) failing.pendingSetup = true;
	const native = await nativeFixture({
		...Object.fromEntries(
			Object.entries(HUB_NAMESPACES).filter(
				([name]) => !["audit", "core", "devices"].includes(name),
			),
		),
		content: CONTENT_MIGRATIONS,
		rawcontent: RAW_CONTENT_MIGRATIONS,
		[REPLY_SOURCE_NAMESPACE]: REPLY_SOURCE_MIGRATIONS,
		...(failing ? { replyfailure: failing.directory } : {}),
	});
	const custody: OwnedFixture = { native };
	owned.push(custody);
	if (failing) failing.pendingSetup = false;
	await bootstrap(native);
	const clock = { wallMs: () => 1_000_000, monotonicMs: () => 50_000 };
	const database = new WorkDatabase(native.store);
	const events = new EventLog(database, clock.wallMs);
	const accounts = new NativeAccounts(database, events, native.audit, clock.wallMs);
	const jobs = new JobQueue(database, events, clock);
	const metadata = new NativeMetadataStore(
		database,
		accounts,
		native.registry,
		jobs,
		events,
		clock,
	);
	const raw = new NativeRawStore(database, accounts, native.registry, clock);
	const parsed = new NativeParsedStore(database, accounts, native.registry, jobs, metadata, raw);
	const revisions = new NativeDraftRevisions(native.store, native.audit, native.key, clock);
	custody.revisions = revisions;
	const replies = new NativeReplySourceStore(database, native.store, revisions, parsed, native.key);
	custody.replies = replies;
	const account: EmailAccount = {
		channel: "email",
		id: newId(),
		userId: owner(native),
		alias: "dytest-reply-mailbox",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1000,
		pluginInstanceId: newId(),
		address: "dytest-reply@example.invalid",
	};
	database.write((scope) => accounts.create(scope, account));
	const ownerEpoch = native.store.read((sql) => native.registry.state(sql).epoch);
	const ref = (overrides: Partial<MetadataAccountRef> = {}): MetadataAccountRef => ({
		accountId: account.id,
		generation: 1,
		pluginInstanceId: account.pluginInstanceId,
		ownerEpoch,
		mode: account.mode,
		...overrides,
	});
	const lease = (messageId: string) =>
		database.write((scope) => {
			const jobId = newId();
			jobs.enqueue(scope, {
				id: jobId,
				accountId: account.id,
				ownerId: account.userId,
				kind: "sync",
				refId: messageId,
			});
			const claimed = jobs.claim(scope, account.id, jobId);
			if (!claimed) throw new Error("DYTEST reply source job not claimed");
			return claimed;
		});
	const apply = (changes: readonly NormalizedChange[]): void => {
		const checkpoint = database.write((scope) => metadata.checkpoint(scope, ref()));
		const handle = lease(newId());
		database.write((scope) =>
			metadata.applyPage(scope, handle, {
				...ref(),
				expectedCursor: checkpoint.cursor,
				expectedRevision: checkpoint.revision,
				cursor: `DYTEST-reply-cursor-${checkpoint.revision + 1}`,
				changes,
			}),
		);
	};
	const project = async (bytes: Uint8Array): Promise<BlobRef> => {
		const writer = database.write((scope) => raw.begin(scope, ref()));
		const decoder = createJsonMemberDecoder("raw");
		const document = new TextEncoder().encode(
			JSON.stringify({ raw: Buffer.from(bytes).toString("base64url") }),
		);
		async function* entity(): AsyncGenerator<Uint8Array> {
			for (let offset = 0; offset < document.length; offset += 4096) {
				const chunk = document.subarray(offset, offset + 4096);
				decoder.countCompressed(chunk.byteLength);
				yield chunk;
			}
		}
		try {
			return await writeJsonMember(decoder, entity(), writer, new AbortController().signal);
		} finally {
			document.fill(0);
		}
	};
	const extract = (messageId: string, blob: BlobRef, mail: ParsedMail): NativeParsedRecord => {
		const handle = lease(messageId);
		const source = database.write((scope) => parsed.capture(scope, handle, ref(), messageId, blob));
		for (let pass = 0; pass < 2; pass++) {
			let offset = 0;
			for (;;) {
				const slice = database.write((scope) => parsed.readSource(scope, source, offset, 4096));
				try {
					if (slice.nextOffset === null) break;
					offset = slice.nextOffset;
				} finally {
					slice.bytes.fill(0);
				}
			}
		}
		return database.write((scope) => parsed.commit(scope, source, mail));
	};
	const seed = async (
		body = "Synthetic original incoming mail",
		existingId?: string,
		threadId?: string,
	): Promise<NativeParsedRecord> => {
		let messageId = existingId;
		if (messageId === undefined) {
			const providerId = `DYTEST-reply-${newId()}`;
			apply([emailMessage(providerId, threadId)]);
			messageId = database.write(
				(scope) =>
					metadata.messages(scope, ref()).find((message) => message.providerId === providerId)?.id,
			);
		}
		if (!messageId) throw new Error("DYTEST original reply metadata missing");
		const bytes = new TextEncoder().encode(
			`From: Sender <sender@example.invalid>\r\nTo: ${account.address}\r\nSubject: Synthetic original\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${body}`,
		);
		try {
			const blob = await project(bytes);
			const mail = await parseMail(bytes, {
				provider: "generic",
				ownerAddresses: [account.address],
			});
			return extract(messageId, blob, mail);
		} finally {
			bytes.fill(0);
		}
	};
	return {
		native,
		store: native.store,
		database,
		accounts,
		jobs,
		metadata,
		raw,
		parsed,
		revisions,
		replies,
		account,
		ref,
		apply,
		seed,
		extract,
	};
}

function emailMessage(providerId: string, threadId = "DYTEST-reply-thread") {
	return {
		kind: "email.message" as const,
		providerId,
		threadId,
		internalDate: 990_000,
		labelIds: ["INBOX"],
		sizeBytes: 123,
	};
}
function creation(f: Fixture, source: NativeParsedRecord): DraftCreation {
	return {
		draftId: newId(),
		accountId: f.account.id,
		conversationId: source.conversationId,
		channel: "email",
		author: { kind: "owner", id: f.account.userId },
		content: {
			channel: "email",
			to: ["sender@example.invalid"],
			cc: [],
			bcc: [],
			subject: "Re: Synthetic original",
			body: "Synthetic reply",
			attachments: [],
		},
		flags: [{ code: "EXTERNAL_LINK", severity: "ack" }],
	};
}
function binding(input: DraftCreation): DraftBinding {
	return {
		draftId: input.draftId,
		accountId: input.accountId,
		conversationId: input.conversationId,
		channel: input.channel,
	};
}
function snapshot(f: Fixture) {
	return f.store.read((sql) => {
		f.native.audit.verify(sql);
		return {
			drafts: sql.get<{ n: number }>("SELECT count(*) AS n FROM main.native_drafts")?.n,
			revisions: sql.get<{ n: number }>("SELECT count(*) AS n FROM main.native_draft_revisions")?.n,
			links: sql.get<{ n: number }>("SELECT count(*) AS n FROM main.native_reply_sources")?.n,
			auditEvents: sql.get<{ n: number }>("SELECT count(*) AS n FROM main.audit_events")?.n,
		};
	});
}
const LINK_SQL = "SELECT payload,mac FROM main.native_reply_sources WHERE draft_id=?";
function savedLink(f: Fixture, draftId: string): Link {
	const row = f.store.read((sql) => sql.get<Link>(LINK_SQL, [draftId]));
	if (!row) throw new Error("DYTEST genuine reply association missing");
	return row;
}
function replaceLink(f: Fixture, draftId: string, row: Link): void {
	// Negative corruption only: the positive row always comes from the genuine module.
	f.store.write((sql) => {
		sql.run("DELETE FROM main.native_reply_sources WHERE draft_id=?", [draftId]);
		sql.run(
			"INSERT INTO main.native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
			[draftId, row.payload, row.mac],
		);
	});
}
function signLink(
	f: Fixture,
	payload: string,
	domain = "draftyak/native-reply-source/v1\0",
	purpose: "drafts" | "handles" = "drafts",
): Link {
	const key = f.native.key.derive(purpose);
	try {
		return {
			payload,
			mac: createHmac("sha256", key)
				.update(domain + payload)
				.digest("hex"),
		};
	} finally {
		key.fill(0);
	}
}
function createLink(f: Fixture, input: DraftCreation, source: NativeParsedRecord) {
	return f.database.write((scope) =>
		f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
	);
}
function appendRevision(f: Fixture, input: DraftCreation): void {
	f.database.write((scope) =>
		f.revisions.appendInTransaction(f.database.sql(scope), {
			...input,
			expectedRev: 1,
			content: { ...input.content, body: "Owner edited reply" },
		}),
	);
}
function readLink(f: Fixture, input: DraftCreation) {
	return f.database.write((scope) => f.replies.read(scope, binding(input)));
}
function answeredMail(f: Fixture, input: DraftCreation) {
	return f.store.write((tx) => f.replies.mailInTransaction(tx, binding(input)));
}
/** The authentic link and audit rows of a creation that never commits. */
function rolledBackCreation(
	f: Fixture,
	input: DraftCreation,
	source: NativeParsedRecord,
): { link: Link; event: AuditRow } {
	const captured: { link: Link; event: AuditRow }[] = [];
	expect(() =>
		f.database.write((scope) => {
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId });
			const sql = f.database.sql(scope),
				link = sql.get<Link>(LINK_SQL, [input.draftId]),
				event = sql.get<AuditRow>("SELECT * FROM main.audit_events ORDER BY seq DESC LIMIT 1");
			if (link && event) captured.push({ link, event });
			throw new Error("DYTEST rolled-back creation");
		}),
	).toThrow("DYTEST rolled-back creation");
	const rows = captured[0];
	if (!rows) throw new Error("DYTEST rolled-back creation rows missing");
	return rows;
}
/** A raw connection holding the database key rewrites one stored audit row. */
function replaceAuditRow(f: Fixture, row: AuditRow): void {
	const raw = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		raw.exec("DROP TRIGGER IF EXISTS audit_no_update");
		raw
			.prepare(
				"UPDATE audit_events SET id=?,at=?,previous=?,mac=? WHERE seq=? AND action=? AND refs=?",
			)
			.run(row.id, row.at, row.previous, row.mac, row.seq, row.action, row.refs);
	} finally {
		raw.close();
	}
}
/** The genuine row reads the same before and after, so only the substituted one is refused. */
function expectRowRefused(f: Fixture, input: DraftCreation, row: Link): void {
	const genuine = savedLink(f, input.draftId),
		before = readLink(f, input);
	expect(row).not.toEqual(genuine);
	replaceLink(f, input.draftId, row);
	expect(() => readLink(f, input)).toThrow(ReplySourceError);
	replaceLink(f, input.draftId, genuine);
	expect(readLink(f, input)).toEqual(before);
}

describe("native immutable reply source association", () => {
	it("creates the draft and unverified original-source link on the same genuine live transaction", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		const associated = f.database.write((scope) => {
			const original = f.database.sql(scope);
			const result = f.replies.create(scope, input, {
				account: f.ref(),
				messageId: source.messageId,
			});
			expect(f.database.sql(scope)).toBe(original);
			const current = f.revisions.currentInTransaction(original, binding(input));
			expect(current.revision.rev).toBe(1);
			expect(result.initialRevisionSha256).toBe(jcsSha256(current.revision));
			return result;
		});
		expect(associated.binding).toEqual(binding(input));
		expect(associated.initialRev).toBe(1);
		expect(associated.currentRev).toBe(1);
		expect(associated.association).toBe("unverified");
		expect(associated.source).toMatchObject({
			account: f.ref(),
			messageId: source.messageId,
			providerId: source.providerId,
			threadId: source.threadId,
			conversationId: source.conversationId,
			raw: source.raw,
			rawSha256: source.rawSha256,
			rawBytes: source.rawBytes,
			sourceCheckpoint: source.sourceCheckpoint,
		});
		expect(associated.source.mailSha256).toBe(jcsSha256(source.mail));
		expect(associated).not.toHaveProperty("mail");
		expect(associated.source).not.toHaveProperty("mail");
		expect(Object.isFrozen(associated)).toBe(true);
		expect(Object.isFrozen(associated.source.account)).toBe(true);
		expect(f.database.write((scope) => f.replies.read(scope, binding(input)))).toEqual(associated);
	});

	it("keeps the authenticated initial source and revision through an ordinary append", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		const first = f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const row = savedLink(f, input.draftId);
		f.database.write((scope) =>
			f.revisions.appendInTransaction(f.database.sql(scope), {
				...input,
				expectedRev: 1,
				content: { ...input.content, body: "Owner edited reply" },
			}),
		);
		const later = f.database.write((scope) => f.replies.read(scope, binding(input)));
		expect(later.currentRev).toBe(2);
		expect(later.initialRev).toBe(1);
		expect(later.initialRevisionSha256).toBe(first.initialRevisionSha256);
		expect(later.source).toEqual(first.source);
		expect(savedLink(f, input.draftId)).toEqual(row);
	});

	it("rolls creation, source link and audit back when the enclosing original write fails", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source),
			before = snapshot(f);
		expect(() =>
			f.database.write((scope) => {
				f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId });
				throw new Error("DYTEST late enclosing failure");
			}),
		).toThrow("DYTEST late enclosing failure");
		expect(snapshot(f)).toEqual(before);
	});

	it.each([
		[
			"fails",
			"BEFORE INSERT ON native_reply_sources BEGIN SELECT RAISE(ABORT, 'DYTEST reply insert failure')",
		],
		[
			"loses its row",
			"AFTER INSERT ON native_reply_sources BEGIN DELETE FROM native_reply_sources WHERE draft_id=NEW.draft_id",
		],
	])(
		"poisons the genuine scope after a late link INSERT %s even when the caller catches it",
		async (_, failingTrigger) => {
			const f = await fixture(failingTrigger),
				source = await f.seed(),
				input = creation(f, source);
			const before = snapshot(f);
			let caught = false;
			expect(() =>
				f.database.write((scope) => {
					try {
						f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId });
					} catch (error) {
						expect(error).toBeInstanceOf(ReplySourceError);
						caught = true;
					}
				}),
			).toThrow();
			expect(caught).toBe(true);
			expect(snapshot(f)).toEqual(before);
		},
	);

	it("refuses wrong account, generation, owner epoch, plugin, mode, conversation and chat inputs", async () => {
		const f = await fixture(),
			source = await f.seed(),
			before = snapshot(f);
		const selections = [
			f.ref({ accountId: newId() }),
			f.ref({ generation: 2 }),
			f.ref({ ownerEpoch: f.ref().ownerEpoch + 1 }),
			f.ref({ pluginInstanceId: newId() }),
			f.ref({ mode: "read_only" }),
		];
		for (const account of selections)
			expect(() =>
				f.database.write((scope) =>
					f.replies.create(scope, creation(f, source), { account, messageId: source.messageId }),
				),
			).toThrow(ReplySourceError);
		for (const change of [{ accountId: newId() }, { conversationId: newId() }])
			expect(() =>
				f.database.write((scope) =>
					f.replies.create(
						scope,
						{ ...creation(f, source), ...change },
						{ account: f.ref(), messageId: source.messageId },
					),
				),
			).toThrow(ReplySourceError);
		const chat = {
			...creation(f, source),
			channel: "chat" as const,
			content: {
				channel: "chat" as const,
				body: "Synthetic chat reply",
				threadTs: null,
				broadcast: false,
			},
		};
		expect(() =>
			f.database.write((scope) =>
				f.replies.create(scope, chat, { account: f.ref(), messageId: source.messageId }),
			),
		).toThrow(ReplySourceError);
		expect(snapshot(f)).toEqual(before);
	});

	it("refuses a missing exact internal source instead of selecting another message from its thread", async () => {
		const f = await fixture(),
			source = await f.seed(),
			before = snapshot(f);
		expect(() =>
			f.database.write((scope) =>
				f.replies.create(scope, creation(f, source), { account: f.ref(), messageId: newId() }),
			),
		).toThrow(ReplySourceError);
		expect(snapshot(f)).toEqual(before);
	});

	it("requires the original live scope and receiver, including with an original SQL facade in a copied scope", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		let retired: WorkScope | undefined;
		f.database.write((scope) => {
			retired = scope;
		});
		if (!retired) throw new Error("DYTEST genuine retired scope missing");
		const originalRetired = retired;
		expect(() => f.replies.read(originalRetired, binding(input))).toThrow(ReplySourceError);
		expect(() =>
			f.database.write((scope) =>
				f.replies.read(Object.freeze({ sql: f.database.sql(scope) }), binding(input)),
			),
		).toThrow();
		expect(() =>
			f.database.write((scope) =>
				NativeReplySourceStore.prototype.read.call(Object.create(f.replies), scope, binding(input)),
			),
		).toThrow();
		expect(
			f.database.write((scope) => f.replies.read(scope, binding(input))).source.messageId,
		).toBe(source.messageId);
	});

	it("refuses another genuine store's scope and another genuine parsed store", async () => {
		const f = await fixture(),
			other = await fixture(),
			source = await f.seed(),
			input = creation(f, source),
			before = snapshot(f);
		expect(() =>
			other.database.write((scope) =>
				f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
			),
		).toThrow();
		expect(() => {
			const wrong = new NativeReplySourceStore(
				f.database,
				f.store,
				f.revisions,
				other.parsed,
				f.native.key,
			);
			try {
				f.database.write((scope) =>
					wrong.create(scope, input, { account: f.ref(), messageId: source.messageId }),
				);
			} finally {
				wrong.destroy();
			}
		}).toThrow(ReplySourceError);
		expect(snapshot(f)).toEqual(before);
	});

	it("refuses a draft without an association and a mismatched draft binding", async () => {
		const f = await fixture(),
			source = await f.seed(),
			plain = creation(f, source);
		f.database.write((scope) => f.revisions.createInTransaction(f.database.sql(scope), plain));
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(plain)))).toThrow(
			ReplySourceError,
		);
		const linked = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, linked, { account: f.ref(), messageId: source.messageId }),
		);
		expect(() =>
			f.database.write((scope) =>
				f.replies.read(scope, { ...binding(linked), accountId: newId() }),
			),
		).toThrow(ReplySourceError);
	});

	it("loses the caller's whole write when it catches the refusal of a draft without a link", async () => {
		const f = await fixture(),
			source = await f.seed(),
			plain = creation(f, source);
		f.database.write((scope) => f.revisions.createInTransaction(f.database.sql(scope), plain));
		const before = snapshot(f);
		expect(() =>
			f.database.write((scope) => {
				f.revisions.appendInTransaction(f.database.sql(scope), { ...plain, expectedRev: 1 });
				expect(() => f.replies.read(scope, binding(plain))).toThrow(ReplySourceError);
			}),
		).toThrow("Durable work scope refused");
		expect(snapshot(f)).toEqual(before);
	});

	it("keeps the exact original source when a later message advances the same thread's checkpoint", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		const first = f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const laterMessage = await f.seed("A later message in the same thread");
		expect(laterMessage.messageId).not.toBe(source.messageId);
		expect(laterMessage.threadId).toBe(source.threadId);
		expect(laterMessage.sourceCheckpoint.revision).toBeGreaterThan(
			source.sourceCheckpoint.revision,
		);
		const read = f.database.write((scope) => f.replies.read(scope, binding(input)));
		expect(read.source).toEqual(first.source);
		expect(read.source.messageId).toBe(source.messageId);
	});

	it("refuses a source deleted by the genuine metadata producer without changing the saved anchor", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const row = savedLink(f, input.draftId);
		f.apply([{ kind: "email.deleted", providerId: source.providerId }]);
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(input)))).toThrow(
			ReplySourceError,
		);
		expect(savedLink(f, input.draftId)).toEqual(row);
	});

	it("refuses changed source metadata instead of reusing the old extraction", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const row = savedLink(f, input.draftId);
		f.apply([{ ...emailMessage(source.providerId), threadId: "DYTEST-changed-thread" }]);
		const gone = () => {
			expect(() => readLink(f, input)).toThrow(ReplySourceError);
			expect(answeredMail(f, input)).toBeUndefined();
		};
		gone();
		// The same text again, but in a conversation that the draft doesn't belong to.
		expect(f.extract(source.messageId, source.raw, source.mail).mail).toEqual(source.mail);
		gone();
		expect(savedLink(f, input.draftId)).toEqual(row);
	});

	it("refuses a genuine replacement extraction for the same internal message ID", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const row = savedLink(f, input.draftId),
			replacement = await f.seed("Changed original bytes", source.messageId);
		expect(replacement.messageId).toBe(source.messageId);
		expect(replacement.rawSha256).not.toBe(source.rawSha256);
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(input)))).toThrow(
			ReplySourceError,
		);
		expect(savedLink(f, input.draftId)).toEqual(row);
	});

	it("still finds the mail when the addresses of its links are stored with it", async () => {
		const f = await fixture(),
			source = await f.seed("DYTEST https://a.example.invalid/?token=DYTEST-link"),
			input = creation(f, source),
			first = createLink(f, input, source);
		const stored = f.store.read((sql) =>
			sql.get<{ json: string }>("SELECT parsed_json AS json FROM main.content_parsed_messages"),
		);
		expect(stored?.json).toContain("token=DYTEST-link");
		expect(readLink(f, input)).toEqual(first);
		expect(answeredMail(f, input)).toEqual(source.mail);
		expect(JSON.stringify(source.mail)).not.toContain("DYTEST-link");
	});

	it("refuses another extraction of the same raw message that changes only Reply-To", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source),
			first = createLink(f, input, source);
		const changed = f.extract(source.messageId, source.raw, {
			...source.mail,
			replyTo: [{ address: "redirected@example.invalid" }],
			replyToHeaderCount: 1,
		});
		expect(changed.mail.replyTo).not.toEqual(source.mail.replyTo);
		expect({ ...changed, mail: source.mail }).toEqual(source);
		expect(() => readLink(f, input)).toThrow(ReplySourceError);
		expect(f.extract(source.messageId, source.raw, source.mail)).toEqual(source);
		expect(readLink(f, input)).toEqual(first);
	});

	it("keeps the link through label changes, until an extraction at a newer checkpoint retires it", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source),
			first = createLink(f, input, source);
		const row = savedLink(f, input.draftId);
		const { providerId, threadId } = source;
		for (const labelIds of [[], ["STARRED"], ["INBOX", "STARRED"]]) {
			f.apply([{ kind: "email.labels", providerId, threadId, labelIds }]);
			expect(readLink(f, input)).toEqual(first);
			expect(answeredMail(f, input)).toEqual(source.mail);
		}
		const reparsed = f.extract(source.messageId, source.raw, source.mail);
		expect(reparsed.sourceCheckpoint.revision).toBeGreaterThan(source.sourceCheckpoint.revision);
		expect({ ...reparsed, sourceCheckpoint: source.sourceCheckpoint }).toEqual(source);
		expect(() => readLink(f, input)).toThrow(ReplySourceError);
		expect(answeredMail(f, input)).toEqual(source.mail);
		expect(savedLink(f, input.draftId)).toEqual(row);
	});

	it("retires the link when the original's account record is replaced", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		createLink(f, input, source);
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, alias: "dytest-reply-renamed" }, 1),
		);
		expect(() => readLink(f, input)).toThrow(ReplySourceError);
	});

	it("refuses a missing parsed extraction without returning a weaker ready result", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		f.store.write((sql) =>
			sql.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [source.messageId]),
		);
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(input)))).toThrow(
			ReplySourceError,
		);
	});

	it.each(["mac", "payload"] as const)(
		"refuses %s corruption of a genuine persisted association",
		async (field) => {
			const f = await fixture(),
				source = await f.seed(),
				input = creation(f, source);
			f.database.write((scope) =>
				f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
			);
			const row = savedLink(f, input.draftId);
			const changed =
				field === "mac"
					? { ...row, mac: row.mac === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) }
					: { ...row, payload: row.payload.replace(source.rawSha256, "0".repeat(64)) };
			expect(changed[field]).not.toBe(row[field]);
			replaceLink(f, input.draftId, changed);
			expect(() => f.database.write((scope) => f.replies.read(scope, binding(input)))).toThrow(
				ReplySourceError,
			);
		},
	);

	it("binds a genuine association to its exact draft rather than accepting a transplanted authenticated row", async () => {
		const f = await fixture(),
			source = await f.seed(),
			first = creation(f, source),
			second = creation(f, source);
		f.database.write((scope) => {
			f.replies.create(scope, first, { account: f.ref(), messageId: source.messageId });
			f.replies.create(scope, second, { account: f.ref(), messageId: source.messageId });
		});
		replaceLink(f, second.draftId, savedLink(f, first.draftId));
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(second)))).toThrow(
			ReplySourceError,
		);
	});

	it.each(["the same", "another"] as const)(
		"refuses a row transplanted from a draft in %s conversation onto a draft at revision 2",
		async (conversation) => {
			const f = await fixture(),
				source = await f.seed(),
				donorSource =
					conversation === "another"
						? await f.seed("Another conversation", undefined, "DYTEST-other-thread")
						: source,
				donor = creation(f, donorSource),
				target = creation(f, source);
			expect(donor.conversationId !== target.conversationId).toBe(conversation === "another");
			createLink(f, donor, donorSource);
			createLink(f, target, source);
			appendRevision(f, target);
			expectRowRefused(f, target, savedLink(f, donor.draftId));
		},
	);

	it.each(["different", "identical"] as const)(
		"refuses the authentic row of a rolled-back creation of the same draft with %s content",
		async (content) => {
			const f = await fixture(),
				earlier = await f.seed("An earlier message in the same thread"),
				source = await f.seed(),
				input = creation(f, source),
				abandoned =
					content === "identical"
						? input
						: { ...input, content: { ...input.content, body: "Rolled-back reply" } },
				{ link } = rolledBackCreation(f, abandoned, earlier),
				committed = createLink(f, input, source),
				rolledBack = JSON.parse(link.payload);
			expect(rolledBack.source.messageId).toBe(earlier.messageId);
			expect(rolledBack.initialRevisionSha256 === committed.initialRevisionSha256).toBe(
				content === "identical",
			);
			expectRowRefused(f, input, link);
			appendRevision(f, input);
			expectRowRefused(f, input, link);
		},
	);

	it("refuses a rolled-back creation's row even when its audit event is written back too", async () => {
		const f = await fixture(),
			earlier = await f.seed("An earlier message in the same thread"),
			source = await f.seed(),
			input = creation(f, source),
			rolledBack = rolledBackCreation(f, input, earlier);
		createLink(f, input, source);
		appendRevision(f, input);
		const genuine = savedLink(f, input.draftId),
			before = readLink(f, input),
			event = f.store.read((sql) =>
				sql.get<AuditRow>("SELECT * FROM main.audit_events WHERE seq=?", [rolledBack.event.seq]),
			);
		if (!event) throw new Error("DYTEST committed creation event missing");
		expect(rolledBack.event).toEqual({
			...event,
			id: rolledBack.event.id,
			mac: rolledBack.event.mac,
		});
		expect(rolledBack.event.mac).not.toBe(event.mac);
		replaceLink(f, input.draftId, rolledBack.link);
		replaceAuditRow(f, rolledBack.event);
		expect(f.revisions.current(binding(input)).draft.rev).toBe(2);
		expect(() => readLink(f, input)).toThrow(ReplySourceError);
		replaceAuditRow(f, event);
		replaceLink(f, input.draftId, genuine);
		expect(readLink(f, input)).toEqual(before);
	});

	it("refuses a correctly signed row for another draft, first revision or creation event", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		createLink(f, input, source);
		const saved = savedLink(f, input.draftId),
			genuine = JSON.parse(saved.payload);
		expect(signLink(f, saved.payload)).toEqual(saved);
		const refuseChanged = (): void => {
			for (const change of [
				{ binding: { ...genuine.binding, draftId: newId() } },
				{ initialRevisionSha256: "0".repeat(64) },
				{ auditEventMac: "0".repeat(64) },
			])
				expectRowRefused(f, input, signLink(f, canonicalize({ ...genuine, ...change })));
		};
		refuseChanged();
		appendRevision(f, input);
		refuseChanged();
	});

	it("signs the stored payload with the drafts subkey under this table's own domain", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		createLink(f, input, source);
		const saved = savedLink(f, input.draftId);
		expect(saved).toEqual(signLink(f, saved.payload));
		for (const domain of ["draftyak/draft-revision/v1\n", ""])
			expectRowRefused(f, input, signLink(f, saved.payload, domain));
		expectRowRefused(f, input, signLink(f, saved.payload, undefined, "handles"));
	});

	it.each([false, true])(
		"stores nothing when creation follows destruction (refusal caught by the caller: %s)",
		async (caught) => {
			const f = await fixture(),
				source = await f.seed(),
				before = snapshot(f);
			f.replies.destroy();
			let refused = false;
			expect(() =>
				f.database.write((scope) => {
					try {
						f.replies.create(scope, creation(f, source), {
							account: f.ref(),
							messageId: source.messageId,
						});
					} catch (error) {
						refused = error instanceof ReplySourceError;
						if (!caught) throw error;
					}
				}),
			).toThrow(caught ? "Durable work scope refused" : ReplySourceError);
			expect(refused).toBe(true);
			expect(snapshot(f)).toEqual(before);
		},
	);

	it("enforces immutable SQL rows and terminal service destruction", async () => {
		const f = await fixture(),
			source = await f.seed(),
			input = creation(f, source);
		f.database.write((scope) =>
			f.replies.create(scope, input, { account: f.ref(), messageId: source.messageId }),
		);
		const row = savedLink(f, input.draftId);
		expect(() =>
			f.store.write((sql) =>
				sql.run("UPDATE main.native_reply_sources SET payload=payload WHERE draft_id=?", [
					input.draftId,
				]),
			),
		).toThrow();
		expect(() =>
			f.store.write((sql) =>
				sql.run(
					"INSERT OR REPLACE INTO main.native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
					[input.draftId, row.payload, row.mac],
				),
			),
		).toThrow();
		expect(savedLink(f, input.draftId)).toEqual(row);
		f.replies.destroy();
		f.replies.destroy();
		expect(() => f.database.write((scope) => f.replies.read(scope, binding(input)))).toThrow(
			ReplySourceError,
		);
	});
});

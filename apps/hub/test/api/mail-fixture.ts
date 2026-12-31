import { createHash } from "node:crypto";
import type { ParsedMail } from "@draftyak/content";
import type { Account } from "@draftyak/protocol/entities/account";
import type { BlobRef, NormalizedChange } from "@draftyak/protocol/normalized-change";
import { NativeAccounts } from "../../src/accounts/records.ts";
import { EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { type JobLease, JobQueue } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { createJsonMemberDecoder, writeJsonMember } from "../../src/plugins/broker/blob/index.ts";
import { HubStore } from "../../src/store/store.ts";
import {
	CONTENT_MIGRATIONS,
	type MetadataAccountRef,
	NativeMetadataStore,
} from "../../src/sync/apply.ts";
import { saveVerifiedSend } from "../../src/sync/own-mail.ts";
import { type NativeParsedSearchPage, NativeParsedStore } from "../../src/sync/parsed.ts";
import { NativeRawStore, RAW_CONTENT_MIGRATIONS } from "../../src/sync/raw-store.ts";
import { type NativeThreadProjection, NativeThreadReader } from "../../src/sync/thread.ts";
import {
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../lifecycle/session-helpers.ts";
import { type NativeApiFixture, openNativeApi } from "./native-api-fixture.ts";

/** Marks what no answer may contain. */
export const HTML = "<p>DYTEST-secret-html</p>";
export const CURSOR = "DYTEST-secret-cursor";
const RAW = new TextEncoder().encode("Subject: DYTEST-secret-raw\r\n\r\nDYTEST");
const rawSha256 = createHash("sha256").update(RAW).digest("hex");

export interface MailSeed {
	readonly thread: string;
	readonly at: number;
	readonly labels?: readonly string[];
	/** False leaves the message without a parsed copy. */
	readonly mail?: Partial<ParsedMail> | false;
}
export interface Mailbox {
	readonly id: string;
	readonly address: string;
	/** The plugin instance that delivers its mail. */
	readonly plugin: string;
	readonly rawRef: string;
	/** Stores messages the way a sync does and returns their ids in the given order. */
	seed(messages: readonly MailSeed[]): string[];
	/** Stores a message's new labels the way a sync does. */
	relabel(messageId: string, labels: readonly string[]): void;
	/** Records the receipt of the hub's own send with this Message-ID. */
	sent(messageId: string, header: string): void;
	search(query: string, before?: string | null, limit?: number): NativeParsedSearchPage;
	/** A provider thread as a prompt gets it. */
	thread(threadId: string, answeredId?: string): NativeThreadProjection;
	/** Signs the mailbox in again: the account gets its next generation and keeps its mail. */
	renew(): Promise<void>;
	/** The same as earlier versions of the hub did it: with a new, empty copy of the mailbox. */
	renewEmpty(): Promise<void>;
	/** Hands the account and its stored mail to another user. */
	give(userId: string): void;
}
export interface MailSource {
	/** A new mailbox, or one that the owner has connected already. */
	mailbox(accountId?: string): Promise<Mailbox>;
	chat(): string;
}
export type MailFixture = NativeApiFixture & MailSource;

export function parsedMail(changes: Partial<ParsedMail> = {}): ParsedMail {
	return {
		rawSha256,
		direction: "inbound",
		auth: { dmarc: "none", reason: "unsupported-provider" },
		from: [{ address: "sender@example.invalid", name: "DYTEST Sender" }],
		to: [{ address: "owner@example.invalid" }],
		cc: [],
		bcc: [],
		replyTo: [],
		subject: "DYTEST subject",
		body: {
			text: "DYTEST body",
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		...(changes.bodyRefusal === undefined && { untrustedHtml: HTML }),
		attachments: [],
		...changes,
	};
}

/** The hub file as a first sync leaves it: the session's own schemas and the stored mail. */
async function createMailSchemas(storage: SessionFixture): Promise<void> {
	const migrations = {
		...HUB_NAMESPACES,
		content: CONTENT_MIGRATIONS,
		rawcontent: RAW_CONTENT_MIGRATIONS,
	};
	const store = new HubStore({
		filename: storage.database,
		nativeBinding,
		masterKey: storage.key(),
		create: true,
		migrations,
	});
	for (const namespace of Object.keys(migrations)) await store.migrate(namespace);
	store.close();
}

export async function openMailApi(): Promise<MailFixture> {
	const storage = sessionFixture("draftyak-mail-api-");
	await createMailSchemas(storage);
	const f = await openNativeApi(storage);
	return { ...f, ...mailSource(f.session) };
}

/** Accounts of the session's owner, and mail stored in them the way a sync does. */
export function mailSource({ store, audit, devices }: HubSession): MailSource {
	const clock = { wallMs: Date.now, monotonicMs: () => performance.now() };
	const database = new WorkDatabase(store);
	const events = new EventLog(database, Date.now);
	const accounts = new NativeAccounts(database, events, audit, Date.now);
	const jobs = new JobQueue(database, events, clock);
	const metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, clock);
	const raw = new NativeRawStore(database, accounts, devices, clock);
	const parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw);
	const threads = new NativeThreadReader(database, metadata, parsed);
	let count = 0;

	function create(channel: object): Account {
		const account = {
			id: newId(),
			userId: devices.currentState().ownerUserId,
			alias: `mail-${count++}`,
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: Date.now(),
			pluginInstanceId: newId(),
			...channel,
		} as Account;
		database.write((scope) => accounts.create(scope, account));
		return account;
	}

	return {
		chat() {
			return create({ channel: "chat", teamId: "DYTEST-team", selfUserId: "DYTEST-user" }).id;
		},
		async mailbox(accountId = ""): Promise<Mailbox> {
			const owner = devices.currentState().ownerUserId ?? "";
			const known =
				accountId === ""
					? undefined
					: database.write((scope) => accounts.get(scope, owner, accountId));
			const account =
				known?.account ?? create({ channel: "email", address: `dytest-${count}@example.invalid` });
			if (account.channel !== "email") throw new Error("Synthetic account is no mailbox");
			const { address } = account;
			let ref: MetadataAccountRef = {
				accountId: account.id,
				generation: known?.generation ?? 1,
				pluginInstanceId: account.pluginInstanceId,
				ownerEpoch: store.read((sql) => devices.state(sql).epoch),
				mode: account.mode,
			};
			const lease = (refId: string): JobLease =>
				database.write((scope) => {
					const id = newId();
					jobs.enqueue(scope, {
						id,
						accountId: account.id,
						ownerId: account.userId,
						kind: "sync",
						refId,
					});
					const claimed = jobs.claim(scope, account.id, id);
					if (!claimed) throw new Error("Synthetic mail job was not claimed");
					return claimed;
				});
			const project = async (): Promise<BlobRef> => {
				const decoder = createJsonMemberDecoder("raw");
				const document = Buffer.from(
					JSON.stringify({ raw: Buffer.from(RAW).toString("base64url") }),
				);
				async function* entity(): AsyncGenerator<Uint8Array> {
					decoder.countCompressed(document.length);
					yield document;
				}
				return writeJsonMember(
					decoder,
					entity(),
					database.write((scope) => raw.begin(scope, ref)),
					new AbortController().signal,
				);
			};
			let blob = await project();
			const sync = (changes: readonly NormalizedChange[]): void => {
				const current = database.write((scope) => metadata.checkpoint(scope, ref));
				const page = lease(newId());
				database.write((scope) =>
					metadata.applyPage(scope, page, {
						...ref,
						expectedCursor: current.cursor,
						expectedRevision: current.revision,
						cursor: `${CURSOR}-${current.revision + 1}`,
						changes,
					}),
				);
			};
			const parse = (messageId: string, mail: ParsedMail): void => {
				const handle = lease(messageId);
				const source = database.write((scope) =>
					parsed.capture(scope, handle, ref, messageId, blob),
				);
				for (let pass = 0; pass < 2; pass++)
					database.write((scope) => parsed.readSource(scope, source, 0, 65_536));
				database.write((scope) => parsed.commit(scope, source, mail));
			};
			const renew = async (empty: boolean): Promise<void> => {
				ref = database.write((scope) => {
					const current = accounts.get(scope, account.userId, account.id);
					if (!current) throw new Error("Synthetic account is missing");
					const { generation } = accounts.replace(scope, current.account, current.generation);
					if (empty)
						database.sql(scope).run(
							`INSERT INTO main.content_checkpoints(account_id,generation,user_id,plugin_instance_id,mode,cursor,revision)
 SELECT account_id,?,user_id,plugin_instance_id,mode,cursor,revision FROM main.content_checkpoints WHERE account_id=? ORDER BY generation DESC LIMIT 1`,
							[generation, account.id],
						);
					return { ...ref, generation };
				});
				blob = await project();
			};
			return {
				id: account.id,
				address,
				plugin: account.pluginInstanceId,
				rawRef: blob.ref,
				give(userId) {
					store.write((tx) => {
						const rows = tx.all<Record<string, string | number>>(
							"SELECT * FROM main.content_parsed_messages WHERE account_id=?",
							[account.id],
						);
						tx.run(
							"UPDATE main.accounts SET user_id=?,account_json=json_set(account_json,'$.userId',?) WHERE id=?",
							[userId, userId, account.id],
						);
						for (const table of ["content_conversations", "content_messages"])
							tx.run(`UPDATE main.${table} SET user_id=? WHERE account_id=?`, [userId, account.id]);
						// The update of a message removes its parsed copy.
						const hex = (value: string): string => Buffer.from(value).toString("hex");
						for (const { seq: _, ...row } of rows) {
							const scope_token = String(row.scope_token).replace(hex(account.userId), hex(userId));
							const values = Object.values({ ...row, user_id: userId, scope_token });
							tx.run(
								`INSERT INTO main.content_parsed_messages(${Object.keys(row).join()}) VALUES(${values.map(() => "?").join()})`,
								values,
							);
						}
					});
				},
				relabel(messageId, labels) {
					const row = store.read((sql) =>
						sql.get<{ providerId: string; threadId: string }>(
							"SELECT m.provider_id AS providerId,c.provider_id AS threadId FROM main.content_messages m JOIN main.content_conversations c ON c.id=m.conversation_id WHERE m.id=?",
							[messageId],
						),
					);
					if (!row) throw new Error("Synthetic mail is missing");
					sync([{ kind: "email.labels", ...row, labelIds: [...labels] }]);
				},
				sent(messageId, messageIdHeader) {
					const saved = store.write((tx) => {
						const row = tx.get<{ providerId: string }>(
							"SELECT provider_id AS providerId FROM main.content_messages WHERE id=?",
							[messageId],
						);
						const send = { accountId: account.id, attemptId: newId(), messageIdHeader };
						return row !== undefined && saveVerifiedSend(tx, { ...send, ...row });
					});
					if (!saved) throw new Error("Synthetic receipt was not recorded");
				},
				search: (query, before = null, limit = 100) =>
					database.write((scope) => parsed.search(scope, ref, query, before, limit)),
				thread: (threadId, answeredId) =>
					database.write((scope) => threads.read(scope, ref, threadId, null, 100, answeredId)),
				renew: () => renew(false),
				renewEmpty: () => renew(true),
				seed(messages) {
					const seeds = messages.map((seed) => ({
						...seed,
						providerId: `DYTEST-message-${count++}`,
					}));
					sync(
						seeds.map(({ providerId, thread, at, labels }) => ({
							kind: "email.message",
							providerId,
							threadId: thread,
							internalDate: at,
							labelIds: [...(labels ?? ["INBOX"])],
							sizeBytes: 123,
						})),
					);
					return seeds.map(({ providerId, mail }) => {
						const row = store.read((sql) =>
							sql.get<{ id: string }>(
								"SELECT id FROM main.content_messages WHERE account_id=? AND provider_id=?",
								[account.id, providerId],
							),
						);
						if (!row) throw new Error("Synthetic mail was not stored");
						if (mail !== false) parse(row.id, parsedMail(mail));
						return row.id;
					});
				},
			};
		},
	};
}

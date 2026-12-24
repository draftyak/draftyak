import { randomBytes } from "node:crypto";
import { parseMail } from "@draftyak/content";
import type { Account } from "@draftyak/protocol/entities/account";
import type { NativeAccounts as NativeAccountsType } from "../../src/accounts/records.ts";
import type { GmailBodyIndex } from "../../src/channels/gmail/body-index.ts";
import type { EventLog as EventLogType } from "../../src/events/log.ts";
import type { DeviceRegistry as DeviceRegistryType } from "../../src/identity/devices.ts";
import type { WorkDatabase as WorkDatabaseType } from "../../src/jobs/database.ts";
import type { JobLease, JobQueue as JobQueueType } from "../../src/jobs/queue.ts";
import type { Clock } from "../../src/kernel/clock.ts";
import type { HubStore as HubStoreType } from "../../src/store/store.ts";
import type {
	MetadataAccountRef,
	NativeMetadataStore as NativeMetadataStoreType,
} from "../../src/sync/apply.ts";
import type { NativeParsedStore as NativeParsedStoreType } from "../../src/sync/parsed.ts";
import type { NativeRawStore as NativeRawStoreType } from "../../src/sync/raw-store.ts";
import type { NativeFixture } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeAccounts },
	{ storedGmailBodies },
	{ EventLog },
	{ WorkDatabase },
	{ JobQueue },
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ createJsonMemberDecoder, writeJsonMember },
	{ NativeMetadataStore },
	{ NativeParsedStore },
	{ NativeRawStore },
	{ bootstrap, closeFixture, fixture: nativeFixture, owner },
] = await Promise.all([
	import("../../src/accounts/records.ts"),
	import("../../src/channels/gmail/body-index.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/plugins/broker/blob/index.ts"),
	import("../../src/sync/apply.ts"),
	import("../../src/sync/parsed.ts"),
	import("../../src/sync/raw-store.ts"),
	import("../authz/native-fixture.ts"),
]);
const LIFECYCLE_NAMESPACES = { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES };
const START = 1_800_000_000_000;
const DAY = 86_400_000;
export type EmailAccount = Extract<Account, { channel: "email" }>;
export const canary = (): string => `dytest${randomBytes(10).toString("hex")}`;

export interface LifecycleServices {
	readonly store: HubStoreType;
	readonly registry: DeviceRegistryType;
	readonly clock: Clock;
	readonly database: WorkDatabaseType;
	readonly events: EventLogType;
	readonly accounts: NativeAccountsType;
	readonly jobs: JobQueueType;
	readonly metadata: NativeMetadataStoreType;
	readonly raw: NativeRawStoreType;
	readonly parsed: NativeParsedStoreType;
}
export interface StoredMail {
	readonly messageId: string;
	readonly rawRef: string;
	readonly bytes: Buffer;
}
export interface LifecycleFixture extends LifecycleServices {
	readonly native: NativeFixture;
	readonly time: { wall: number; monotonic: number };
	readonly bodies: GmailBodyIndex;
	advance(ms: number): void;
	mailbox(overrides?: Partial<EmailAccount>): EmailAccount;
	/** Any account change starts a new generation. */
	change(account: EmailAccount, overrides: Partial<EmailAccount>): EmailAccount;
	/** What a reset of the paired devices leaves: the next owner epoch, set up again. */
	newEpoch(): void;
	ref(account: EmailAccount): MetadataAccountRef;
	lease(account: EmailAccount, refId?: string): JobLease;
	metadataOf(account: EmailAccount, providerId: string): string;
	/** Raw bytes only: a body that wasn't parsed yet, or a draft's attachment. */
	rawObject(account: EmailAccount, bytes: Uint8Array, lastPart?: Promise<void>): Promise<string>;
	/** Makes a raw object the message's body, as fetching it would. */
	keep(account: EmailAccount, messageId: string, rawRef: string): void;
	/** A message with its metadata, raw bytes, parsed text and search rows, all from the real stores. */
	mail(account: EmailAccount, providerId: string, text: string): Promise<StoredMail>;
	count(table: string): number;
	cleanup(): Promise<void>;
}

function services(
	native: NativeFixture,
	time: { wall: number; monotonic: number },
): LifecycleServices {
	const clock = { wallMs: () => time.wall, monotonicMs: () => time.monotonic };
	const { store, audit, registry } = native;
	const database = new WorkDatabase(store),
		events = new EventLog(database, clock.wallMs),
		accounts = new NativeAccounts(database, events, audit, clock.wallMs),
		jobs = new JobQueue(database, events, clock),
		metadata = new NativeMetadataStore(database, accounts, registry, jobs, events, clock),
		raw = new NativeRawStore(database, accounts, registry, clock),
		parsed = new NativeParsedStore(database, accounts, registry, jobs, metadata, raw);
	return { store, registry, clock, database, events, accounts, jobs, metadata, raw, parsed };
}

export async function lifecycleFixture(): Promise<LifecycleFixture> {
	const native = await nativeFixture(
		Object.fromEntries(
			Object.entries(LIFECYCLE_NAMESPACES).filter(
				([name]) => !["audit", "core", "devices"].includes(name),
			),
		),
	);
	try {
		await bootstrap(native);
		const time = { wall: START, monotonic: 50_000 };
		const f: LifecycleFixture = {
			...services(native, time),
			native,
			time,
			bodies: storedGmailBodies,
			advance(ms: number): void {
				time.wall += ms;
				time.monotonic += ms;
			},
			mailbox(overrides: Partial<EmailAccount> = {}): EmailAccount {
				const account: EmailAccount = {
					channel: "email",
					id: newId(),
					userId: owner(native),
					alias: "dytest-mailbox",
					mode: "full",
					status: "active",
					deletionDeadline: null,
					historyLimitDays: 30,
					disclosureVersion: 1,
					createdAt: START - DAY,
					pluginInstanceId: newId(),
					address: "dytest-owner@example.invalid",
					...overrides,
				};
				f.database.write((scope) => f.accounts.create(scope, account));
				return account;
			},
			change(account: EmailAccount, overrides: Partial<EmailAccount>): EmailAccount {
				const next = { ...account, ...overrides },
					{ generation } = f.ref(account);
				f.database.write((scope) => f.accounts.replace(scope, next, generation));
				return next;
			},
			newEpoch(): void {
				f.store.write((sql) => {
					sql.run(
						"UPDATE main.device_authority SET epoch=epoch+1,bootstrap_done=0 WHERE singleton=1",
					);
					sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1");
				});
			},
			ref(account: EmailAccount): MetadataAccountRef {
				return f.database.write((scope) => {
					const record = f.accounts.get(scope, account.userId, account.id);
					if (!record) throw new Error("Fixture account is gone");
					return {
						accountId: account.id,
						generation: record.generation,
						pluginInstanceId: account.pluginInstanceId,
						ownerEpoch: f.registry.state(f.database.sql(scope)).epoch,
						mode: record.account.mode,
					};
				});
			},
			lease(account: EmailAccount, refId = newId()): JobLease {
				return f.database.write((scope) => {
					const id = newId();
					f.jobs.enqueue(scope, {
						id,
						accountId: account.id,
						ownerId: account.userId,
						kind: "sync",
						refId,
					});
					const lease = f.jobs.claim(scope, account.id, id);
					if (!lease) throw new Error("Fixture job was not claimed");
					return lease;
				});
			},
			metadataOf(account: EmailAccount, providerId: string): string {
				const ref = f.ref(account),
					lease = f.lease(account);
				f.database.write((scope) => {
					const at = f.metadata.checkpoint(scope, ref);
					f.metadata.applyPage(scope, lease, {
						...ref,
						expectedCursor: at.cursor,
						expectedRevision: at.revision,
						cursor: `DYTEST-cursor-${at.revision + 1}`,
						changes: [
							{
								kind: "email.message",
								providerId,
								threadId: `DYTEST-thread-${providerId}`,
								internalDate: time.wall - 1_000,
								labelIds: ["INBOX"],
								sizeBytes: 100,
							},
						],
					});
				});
				const id = f.store.read((sql) =>
					sql.get<{ id: string }>(
						"SELECT id FROM main.content_messages WHERE account_id=? AND generation=? AND provider_id=?",
						[account.id, ref.generation, providerId],
					),
				)?.id;
				if (!id) throw new Error("Fixture message is missing");
				return id;
			},
			async rawObject(
				account: EmailAccount,
				bytes: Uint8Array,
				lastPart?: Promise<void>,
			): Promise<string> {
				const ref = f.ref(account);
				const writer = f.database.write((scope) => f.raw.begin(scope, ref));
				const decoder = createJsonMemberDecoder("raw");
				const document = Buffer.from(
					JSON.stringify({ raw: Buffer.from(bytes).toString("base64url") }),
				);
				async function* entity(): AsyncGenerator<Uint8Array> {
					for (let offset = 0; offset < document.length; offset += 65_536) {
						if (offset + 65_536 >= document.length) await lastPart;
						const part = document.subarray(offset, offset + 65_536);
						decoder.countCompressed(part.length);
						yield part;
					}
				}
				const blob = await writeJsonMember(decoder, entity(), writer, new AbortController().signal);
				return blob.ref;
			},
			async mail(account: EmailAccount, providerId: string, text: string): Promise<StoredMail> {
				const messageId = f.metadataOf(account, providerId);
				const bytes = Buffer.from(
					`From: Sender <sender@example.invalid>\r\nTo: ${account.address}\r\nSubject: ${text}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n`,
				);
				const rawRef = await f.rawObject(account, bytes),
					ref = f.ref(account),
					lease = f.lease(account, messageId);
				const source = f.database.write((scope) =>
					f.parsed.capture(scope, lease, ref, messageId, { ref: rawRef }),
				);
				for (let pass = 0; pass < 2; pass++)
					f.database.write((scope) => f.parsed.readSource(scope, source, 0));
				const mail = await parseMail(bytes, {
					provider: "generic",
					ownerAddresses: [account.address],
				});
				f.database.write((scope) => f.parsed.commit(scope, source, mail));
				f.keep(account, messageId, rawRef);
				return { messageId, rawRef, bytes };
			},
			keep(account: EmailAccount, messageId: string, rawRef: string): void {
				const { generation } = f.ref(account);
				f.store.write((sql) =>
					sql.run("INSERT INTO main.gmail_bodies VALUES(?,?,?,?,?,?,NULL)", [
						messageId,
						account.id,
						generation,
						rawRef,
						time.wall,
						time.wall,
					]),
				);
			},
			count: (table) =>
				f.store.read(
					(sql) => sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n ?? -1,
				),
			cleanup: () => closeFixture(native),
		};
		return f;
	} catch (error) {
		await closeFixture(native);
		throw error;
	}
}

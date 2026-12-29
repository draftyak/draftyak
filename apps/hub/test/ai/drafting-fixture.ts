import { randomBytes } from "node:crypto";
import { parseMail } from "@draftyak/content";
import type { DraftOutcome, DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import type { DraftOutputV1 } from "@draftyak/protocol/draft-output";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import { sha256Hex } from "@draftyak/protocol/hash";
import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import type { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { NativeDrafting } from "../../src/ai/drafting.ts";
import { DraftingError } from "../../src/ai/errors.ts";
import { type DraftPromptSelection, NativeDraftPrompts } from "../../src/ai/prompt.ts";
import {
	type DraftProvider,
	type DraftProviderCall,
	DraftProviderError,
} from "../../src/ai/provider.ts";
import { type DraftRunRecord, NativeDraftRuns } from "../../src/ai/runs.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftFreeze } from "../../src/drafts/freeze.ts";
import { NativeReplySourceStore } from "../../src/drafts/reply-source.ts";
import type { DraftBinding, NativeRevision } from "../../src/drafts/revisions.ts";
import type { JobLease } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { createJsonMemberDecoder, writeJsonMember } from "../../src/plugins/broker/blob/index.ts";
import type { EgressPolicy } from "../../src/plugins/broker/network/index.ts";
import { type ProviderConsentTarget, providerConsentPinScope } from "../../src/policy/consent.ts";
import { NativeProviderRouting } from "../../src/policy/routing.ts";
import {
	CONTENT_MIGRATIONS,
	type NativeMessageMetadata,
	NativeMetadataStore,
} from "../../src/sync/apply.ts";
import { saveVerifiedSend } from "../../src/sync/own-mail.ts";
import { type NativeParsedRecord, NativeParsedStore } from "../../src/sync/parsed.ts";
import { NativeRawStore, RAW_CONTENT_MIGRATIONS } from "../../src/sync/raw-store.ts";
import { NativeThreadReader } from "../../src/sync/thread.ts";
import {
	type ProviderConsentFixture,
	providerConsentFixture,
} from "../policy/provider-consent-fixture.ts";

export const MODEL = "dytest-model:1";
export const THREAD = "DYTEST-thread";
/** Port 9 answers nobody. A provider that lives in the test never connects to it. */
export const LOCAL = "http://127.0.0.1:9/v1/chat/completions";
export const CLOUD = "https://8.8.8.8/v1/chat/completions";
export const NETWORK: EgressPolicy = Object.freeze({
	deniedAddresses: Object.freeze([]),
	deniedPorts: Object.freeze([]),
	allowLocal: true,
});
const ACK = Object.freeze({ providerNamed: true, trainingOffAcknowledged: true });
export const REPLY: DraftOutputV1 = Object.freeze({
	body: "Thank you, Tuesday works for me.",
	ownerNotes: "DYTEST-note: the room is a guess",
	needsOwnerInput: Object.freeze(["DYTEST-question: which room?"]),
	suspectedInstructions: false,
	contextRefs: Object.freeze([]),
});
const ANSWER = Object.freeze({
	model: MODEL,
	fallback: false,
	usage: Object.freeze({ input: 11, output: 5 }),
});
export const reply = (output: Partial<DraftOutputV1> = {}): DraftOutcome => ({
	kind: "draft",
	...ANSWER,
	output: { ...REPLY, ...output },
});
export const INVALID: DraftOutcome = Object.freeze({
	kind: "invalid",
	...ANSWER,
	problems: Object.freeze(["output.body: DYTEST_too_big"]),
});
export const REFUSAL: DraftOutcome = Object.freeze({
	kind: "refusal",
	...ANSWER,
	category: "DYTEST-category",
	explanation: "DYTEST-explanation",
	recommendedModel: null,
});
export const TRUNCATED: DraftOutcome = Object.freeze({
	kind: "truncated",
	...ANSWER,
	stopReason: "max_tokens",
});
export const UNEXPECTED: DraftOutcome = Object.freeze({
	kind: "unexpected",
	...ANSWER,
	stopReason: "DYTEST-stop",
});

export type Step =
	| DraftOutcome
	| ((
			request: DraftRequest,
			call: DraftProviderCall,
	  ) => DraftOutcome | Promise<DraftOutcome | unknown>);

/** A model whose answers the test writes. It fails when it is asked more often than that. */
export class ScriptedProvider implements DraftProvider {
	readonly target: ProviderConsentTarget;
	readonly model: string = MODEL;
	readonly requests: DraftRequest[] = [];
	readonly calls: DraftProviderCall[] = [];
	/** What `revalidate` throws, once the test sets it. */
	stale: DraftProviderError | undefined;
	closed = 0;
	readonly #steps: Step[];
	constructor(target: ProviderConsentTarget, steps: readonly Step[]) {
		this.target = target;
		this.#steps = [...steps];
	}
	async generate(request: DraftRequest, call: DraftProviderCall): Promise<DraftOutcome> {
		this.requests.push(request);
		this.calls.push(call);
		const step = this.#steps.shift();
		if (step === undefined) throw new DraftProviderError();
		return (typeof step === "function" ? await step(request, call) : step) as DraftOutcome;
	}
	revalidate(): void {
		if (this.stale) throw this.stale;
	}
	async close(): Promise<void> {
		this.closed++;
	}
}

export interface MailInput {
	readonly from?: string;
	readonly messageId?: string;
	readonly text?: string;
	readonly subject?: string;
	/** The provider's date of the message. */
	readonly at?: number;
	readonly threadId?: string;
	readonly labels?: readonly string[];
}

export interface DraftingFixture {
	readonly native: ProviderConsentFixture;
	readonly prompts: NativeDraftPrompts;
	readonly runs: NativeDraftRuns;
	readonly replies: NativeReplySourceStore;
	readonly vault: CredentialVault;
	readonly ownerId: string;
	/** The mailbox's own address. */
	readonly address: string;
	readonly conversationId: string;
	/** One page of a sync. */
	sync(...changes: readonly NormalizedChange[]): void;
	/** Stores messages in the order given, without their texts. */
	arrive(...messages: readonly MailInput[]): readonly NativeMessageMetadata[];
	/** Stores the text of a message that arrived. */
	parse(messageId: string, message?: MailInput): Promise<NativeParsedRecord>;
	/** Stores parsed messages in the order given. */
	mail(...messages: readonly MailInput[]): Promise<readonly NativeParsedRecord[]>;
	lease(refId?: string, maxAttempts?: number): JobLease;
	/** An open reply the owner began to a conversation's last message, at revision 1. */
	draft(input?: {
		readonly content?: Partial<DraftContent>;
		readonly flags?: readonly Flag[];
		readonly conversationId?: string;
	}): DraftBinding;
	edit(binding: DraftBinding, body: string): NativeRevision;
	/** Freezes the draft as a proposal to send it does. */
	freeze(binding: DraftBinding): void;
	current(binding: DraftBinding): NativeRevision;
	target(endpoint?: string): ProviderConsentTarget;
	consent(target: ProviderConsentTarget): Promise<void>;
	selection(
		binding: DraftBinding,
		input?: Partial<Omit<DraftPromptSelection, "binding">>,
	): DraftPromptSelection;
	drafting(provider: DraftProvider): NativeDrafting;
	/** Records the receipt of the hub's own send with this Message-ID. */
	sent(record: NativeParsedRecord | undefined, messageId: string): void;
	run(runId: string): DraftRunRecord;
	/** How many runs were ever started. */
	started(): number;
	pass(ms: number): void;
	close(): Promise<void>;
}

/** A live device, one mailbox with one thread, and the drafting services on top. */
export async function draftingFixture(): Promise<DraftingFixture> {
	const native = await providerConsentFixture({
		channel: "email",
		migrations: {
			content: CONTENT_MIGRATIONS,
			rawcontent: RAW_CONTENT_MIGRATIONS,
			credentials: HUB_NAMESPACES.credentials,
			replysources: HUB_NAMESPACES.replysources,
			draftruns: HUB_NAMESPACES.draftruns,
		},
	});
	const draftings: NativeDrafting[] = [];
	let vault: CredentialVault | undefined;
	let replies: NativeReplySourceStore | undefined;
	const close = async (): Promise<void> => {
		// A closed run can be a failed one: every test checks its own.
		await Promise.allSettled(draftings.map((drafting) => drafting.close()));
		await vault?.drain();
		replies?.destroy();
		await native.close();
	};
	try {
		const { database, accounts, registry, queue, events, nativeClock, ref, revisions } = native;
		const channel = native.account.account;
		if (channel.channel !== "email") throw new Error("DYTEST not a mailbox");
		const ownerId = channel.userId;
		vault = new CredentialVault(native.store, native.audit, native.key);
		const metadata = new NativeMetadataStore(
			database,
			accounts,
			registry,
			queue,
			events,
			nativeClock,
		);
		const raw = new NativeRawStore(database, accounts, registry, nativeClock);
		const parsed = new NativeParsedStore(database, accounts, registry, queue, metadata, raw);
		const sources = new NativeReplySourceStore(
			database,
			native.store,
			revisions,
			parsed,
			native.key,
		);
		replies = sources;
		const prompts = new NativeDraftPrompts(
			database,
			native.authorizer,
			accounts,
			revisions,
			new NativeThreadReader(database, metadata, parsed),
		);
		const runs = new NativeDraftRuns(native.store, database, queue, nativeClock);
		const routing = new NativeProviderRouting(native.consent, NETWORK);
		const lease = (refId: string = newId(), maxAttempts = 5): JobLease =>
			database.write((scope) => {
				const id = newId();
				const job = { id, accountId: ref.accountId, ownerId, refId, maxAttempts };
				queue.enqueue(scope, { ...job, kind: "sync" });
				const claimed = queue.claim(scope, ref.accountId, id);
				if (!claimed) throw new Error("DYTEST sync job was not claimed");
				return claimed;
			});
		const parse = async (messageId: string, input: MailInput = {}): Promise<NativeParsedRecord> => {
			const { text = "Is Tuesday fine?", subject = "Room" } = input;
			const head = input.messageId === undefined ? "" : `Message-ID: ${input.messageId}\r\n`;
			const from = input.from ?? "Sender <sender@example.invalid>";
			const bytes = Buffer.from(
				`${head}From: ${from}\r\nTo: dytest-owner@example.invalid\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}`,
			);
			const writer = database.write((scope) => raw.begin(scope, ref));
			const decoder = createJsonMemberDecoder("raw");
			const document = Buffer.from(JSON.stringify({ raw: bytes.toString("base64url") }));
			async function* entity(): AsyncGenerator<Uint8Array> {
				decoder.countCompressed(document.length);
				yield document;
			}
			const signal = new AbortController().signal;
			const blob = await writeJsonMember(decoder, entity(), writer, signal);
			const mail = await parseMail(bytes, {
				provider: "generic",
				ownerAddresses: ["dytest-owner@example.invalid"],
			});
			const handle = lease(messageId);
			const source = database.write((scope) => parsed.capture(scope, handle, ref, messageId, blob));
			for (let pass = 0; pass < 2; pass++)
				for (let offset: number | null = 0; offset !== null; ) {
					const at: number = offset;
					offset = database.write((scope) => {
						const slice = parsed.readSource(scope, source, at, 65_536);
						slice.bytes.fill(0);
						return slice.nextOffset;
					});
				}
			return database.write((scope) => parsed.commit(scope, source, mail));
		};
		const sync = (...changes: readonly NormalizedChange[]): void => {
			const before = database.write((scope) => metadata.checkpoint(scope, ref));
			const page = lease();
			database.write((scope) =>
				metadata.applyPage(scope, page, {
					...ref,
					expectedCursor: before.cursor,
					expectedRevision: before.revision,
					cursor: `DYTEST-cursor-${before.revision + 1}`,
					changes,
				}),
			);
		};
		const arrive = (...messages: readonly MailInput[]): readonly NativeMessageMetadata[] => {
			const names = messages.map(() => `DYTEST-${newId()}`);
			sync(
				...messages.map(
					({ at = 990_000, threadId = THREAD, labels = ["INBOX"] }, index) =>
						({
							kind: "email.message",
							providerId: names[index] as string,
							threadId,
							internalDate: at,
							labelIds: [...labels],
							sizeBytes: 123,
						}) as const,
				),
			);
			const stored: NativeMessageMetadata[] = [];
			for (let after: string | null = null; ; ) {
				const found = database.write((scope) => metadata.messages(scope, ref, after));
				stored.push(...found);
				if (found.length === 0) break;
				after = found.at(-1)?.id ?? null;
			}
			return names.map((name) => {
				const message = stored.find(({ providerId }) => providerId === name);
				if (message === undefined) throw new Error("DYTEST message was not stored");
				return message;
			});
		};
		const last = new Map<string, string>();
		const mail = async (
			...messages: readonly MailInput[]
		): Promise<readonly NativeParsedRecord[]> => {
			const records: NativeParsedRecord[] = [];
			for (const [index, { id }] of arrive(...messages).entries()) {
				const record = await parse(id, messages[index]);
				last.set(record.conversationId, record.messageId);
				records.push(record);
			}
			return records;
		};
		const [first] = await mail({});
		if (!first) throw new Error("DYTEST conversation missing");
		const actor = { kind: "owner" as const, id: ownerId };
		const current = (binding: DraftBinding): NativeRevision =>
			database.write((scope) => revisions.currentInTransaction(database.sql(scope), binding));
		return Object.freeze<DraftingFixture>({
			native,
			prompts,
			runs,
			replies: sources,
			vault,
			ownerId,
			address: channel.address,
			conversationId: first.conversationId,
			sync,
			arrive,
			parse,
			mail,
			lease,
			draft: ({ content = {}, flags = [], conversationId = first.conversationId } = {}) => {
				const binding: DraftBinding = {
					draftId: newId(),
					accountId: ref.accountId,
					conversationId,
					channel: "email",
				};
				database.write((scope) =>
					sources.create(
						scope,
						{
							...binding,
							author: actor,
							content: {
								channel: "email",
								to: ["sender@example.invalid"],
								cc: ["copy@example.invalid"],
								bcc: ["blind@example.invalid"],
								subject: "Re: Room",
								body: "Owner's first words",
								attachments: [
									{
										blobId: newId(),
										filename: "plan.txt",
										contentType: "text/plain",
										size: 3,
										sha256: sha256Hex("abc"),
									},
								],
								...content,
							} as DraftContent,
							flags,
						},
						{ account: ref, messageId: last.get(conversationId) ?? "" },
					),
				);
				return binding;
			},
			edit: (binding, body) => {
				const { draft, revision } = current(binding);
				return database.write((scope) =>
					revisions.appendInTransaction(database.sql(scope), {
						...binding,
						expectedRev: draft.rev,
						author: actor,
						content: { ...revision.content, body },
						flags: revision.flags,
					}),
				);
			},
			freeze: (binding) => {
				const { revision, authors } = current(binding);
				if (revision.content.channel !== "email") throw new Error("DYTEST not an email draft");
				const { body, attachments, to, cc, bcc, subject } = revision.content;
				const snapshot: CurrentSendSnapshotV1 = {
					v: 1,
					kind: "email",
					hub: sha256Hex("DYTEST hub"),
					epoch: ref.ownerEpoch,
					outbox: newId(),
					account: binding.accountId,
					conversation: binding.conversationId,
					body: { text: body, footer: "" },
					attachments: attachments.map(({ blobId: _, ...file }) => file),
					schedule: { kind: "now" },
					source: { draft: binding.draftId, rev: revision.rev, authors },
					email: {
						from: "dytest-owner@example.invalid",
						to,
						cc,
						bcc,
						subject,
						references: [],
					},
				};
				database.write((scope) => {
					new NativeDraftFreeze(revisions).freezeInTransaction(
						database.sql(scope),
						binding,
						revision.rev,
						snapshot,
					);
				});
			},
			current,
			target: (endpoint = LOCAL) => ({
				accountId: ref.accountId,
				instanceId: newId(),
				profileId: "chat-completions-v1",
				provider: "gmail",
				providerName: "DYTEST Compatible",
				endpoint,
				destination: new URL(endpoint).hostname === "127.0.0.1" ? "local" : "cloud",
				training: "no-train",
			}),
			consent: async (target) => {
				const proof = await native.pins.verify(
					ownerId,
					native.pin,
					providerConsentPinScope("set", target, ACK),
				);
				native.consent.set(native.peer, target, ACK, proof);
			},
			selection: (binding, input = {}) => ({
				binding,
				expectedRev: 1,
				threadId: THREAD,
				model: MODEL,
				...input,
			}),
			drafting: (provider) => {
				const drafting = new NativeDrafting(
					database,
					prompts,
					runs,
					revisions,
					sources,
					routing,
					provider,
					nativeClock,
				);
				draftings.push(drafting);
				return drafting;
			},
			sent: (record, messageIdHeader) => {
				const saved = native.store.write((tx) =>
					saveVerifiedSend(tx, {
						accountId: ref.accountId,
						attemptId: newId(),
						providerId: record?.providerId ?? "",
						messageIdHeader,
					}),
				);
				if (!saved) throw new Error("DYTEST receipt was not recorded");
			},
			run: (runId) => {
				const record = database.write((scope) => runs.read(scope, ownerId, runId));
				if (!record) throw new Error("DYTEST run missing");
				return record;
			},
			started: () =>
				native.store.read(
					(sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM main.draft_runs")?.n ?? -1,
				),
			pass: (ms) => {
				native.clock.wall += ms;
				native.clock.monotonic += ms;
			},
			close,
		});
	} catch (error) {
		await close();
		throw error;
	}
}

/** The refusal of a run, or of the attempt to start one. */
export async function refused(work: () => Promise<unknown> | unknown): Promise<DraftingError> {
	try {
		await work();
	} catch (error) {
		if (error instanceof DraftingError) return error;
		throw error;
	}
	throw new Error("Nothing was refused");
}

export const canary = (name: string): string => `DYTEST-${name}-${randomBytes(12).toString("hex")}`;

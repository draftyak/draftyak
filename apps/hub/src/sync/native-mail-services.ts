import { setImmediate as yieldTurn } from "node:timers/promises";
import { NativeAccounts } from "../accounts/records.ts";
import type { AuditChain } from "../audit/chain.ts";
import { NativeContacts } from "../contacts/service.ts";
import { NativeMailIngestor } from "../content/ingest.ts";
import { EventLog } from "../events/log.ts";
import type { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { JobQueue } from "../jobs/queue.ts";
import { fields } from "../jobs/values.ts";
import type { Clock } from "../kernel/clock.ts";
import { assertHubSessionAdmission } from "../lifecycle/session.ts";
import type { JsonMemberMessage } from "../plugins/broker/blob/decoder.ts";
import type { JsonMemberWriter } from "../plugins/broker/blob/projection.ts";
import type { HubStore } from "../store/store.ts";
import type { MetadataAccountRef } from "./account-ref.ts";
import { NativeMetadataStore } from "./apply.ts";
import { NativeChatStore } from "./chat-store.ts";
import { NativeSyncCursors } from "./cursors.ts";
import { NativeSyncEngine } from "./engine.ts";
import { NativeSyncPages } from "./pages.ts";
import { NativeParsedStore } from "./parsed.ts";
import {
	NativeRawStore,
	RAW_CONTENT_STAGING_MS,
	RawContentError,
	RawContentUnwritableError,
	type RawWriteLimits,
} from "./raw-store.ts";

/**
 * The one set of mail services of an unlocked hub. A transaction scope belongs to the database
 * that opened it, so work that joins several of these services has to use these very objects.
 */
export interface NativeMailServices {
	readonly database: WorkDatabase;
	readonly events: EventLog;
	readonly accounts: NativeAccounts;
	readonly jobs: JobQueue;
	readonly metadata: NativeMetadataStore;
	/** For reads. Its own `begin` refuses: every writer comes from `openRawWriter`. */
	readonly raw: NativeRawStore;
	readonly parsed: NativeParsedStore;
	readonly cursors: NativeSyncCursors;
	readonly pages: NativeSyncPages;
	readonly engine: NativeSyncEngine;
	readonly ingestor: NativeMailIngestor;
	readonly chat: NativeChatStore;
	/**
	 * Removes expired unfinished bytes, then opens a writer that the session aborts when it closes.
	 * Refuses with RawContentError, like every call of the writer.
	 */
	openRawWriter(account: MetadataAccountRef, limits?: RawWriteLimits): Promise<JsonMemberWriter>;
}

/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeMailServicesHandle {
	get(): NativeMailServices;
	beginClose(): void;
	close(): Promise<void>;
}

interface OpenWriter {
	readonly writer: JsonMemberWriter;
	/** Monotonic. From here on the store refuses the writer, whoever still holds it. */
	readonly endsAt: number;
	stopped: boolean;
}

// Four unfinished objects of 512 chunks fit in the store; one pass removes 64 chunks of one object.
const CLEANUP_PASSES = 32;
const SEARCH_EVERY_MS = 86_400_000;
const ACCOUNT_FIELDS = ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"];
const write = WorkDatabase.prototype.write;
const begin = NativeRawStore.prototype.begin;
const expire = NativeRawStore.prototype.expireStaging;
const expireUnreferenced = NativeRawStore.prototype.expireUnreferenced;
const retire = NativeChatStore.prototype.retire;

function refuse(): never {
	throw new RawContentError();
}

class SessionRawStore extends NativeRawStore {
	override begin(): never {
		return refuse();
	}
}

/** Builds the services without touching the store. The original session caches this handle. */
export function createNativeMailServicesHandle(
	session: unknown,
	store: HubStore,
	devices: DeviceRegistry,
	audit: AuditChain,
	clock: Clock,
): NativeMailServicesHandle {
	const wall = (): number => clock.wallMs();
	const database = new WorkDatabase(store);
	const events = new EventLog(database, wall);
	const accounts = new NativeAccounts(database, events, audit, wall);
	const jobs = new JobQueue(database, events, clock);
	const metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, clock);
	const raw = new SessionRawStore(database, accounts, devices, clock);
	const parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw);
	const cursors = new NativeSyncCursors(database, metadata, devices, jobs, accounts, clock);
	const chat = new NativeChatStore(database, accounts, devices, jobs, events, clock);
	const contacts = new NativeContacts(database, accounts, devices, clock);

	let phase: "open" | "closing" | "closed" = "open";
	let used = false;
	let closing: Promise<void> | undefined;
	let searchAt = 0;
	const writers = new Set<OpenWriter>();
	const calls = new Set<Promise<unknown>>();

	const track = <T>(running: Promise<T>): Promise<T> => {
		const ended = (): void => {
			calls.delete(running);
		};
		calls.add(running);
		void running.then(ended, ended);
		return running;
	};
	const call = <T>(work: () => Promise<T>): Promise<T> =>
		phase === "open" ? track(work().catch(refuse)) : Promise.reject(new RawContentError());

	/** A writer stays listed until its bytes are gone, so a later cleaning or close tries again. */
	const discard = async (entry: OpenWriter): Promise<void> => {
		entry.stopped = true;
		writers.add(entry);
		await entry.writer.abort();
		writers.delete(entry);
	};
	/** The end of a session doesn't wait for a full or failing disk: the next start finds the rows. */
	const leave = async (entry: OpenWriter): Promise<void> => {
		try {
			await discard(entry);
		} catch (error) {
			if (!(error instanceof RawContentUnwritableError)) throw error;
			writers.delete(entry);
		}
	};
	/** Never fails: a hub without an owner has nothing to clean, and `begin` keeps its own limits. */
	const clean = async (): Promise<void> => {
		const now = clock.monotonicMs();
		// A commit can end during an earlier removal; its writer is no longer listed then.
		for (const entry of [...writers])
			if (writers.has(entry) && (entry.stopped || now >= entry.endsAt))
				await discard(entry).catch(() => {});
		for (let pass = 0; pass < CLEANUP_PASSES && phase === "open"; pass++) {
			try {
				if (!write.call(database, (scope) => expire.call(raw, scope).more)) return;
			} catch {
				return;
			}
			await yieldTurn();
		}
	};
	/** Once a day. Stored bytes take no writer's room, so no opening waits for this search. */
	const search = async (): Promise<void> => {
		const now = clock.monotonicMs();
		if (now < searchAt) return;
		searchAt = now + SEARCH_EVERY_MS;
		try {
			do await yieldTurn();
			while (
				phase === "open" &&
				write.call(database, (scope) => expireUnreferenced.call(raw, scope).more)
			);
		} catch {
			// The next opening tries again.
			searchAt = 0;
		}
	};
	/** A failed step ends its writer. The object of a finished one stays: it isn't listed any more. */
	const guarded = (entry: OpenWriter): JsonMemberWriter => {
		const step = <T>(work: () => Promise<T>): Promise<T> =>
			call(async () => {
				try {
					return await work();
				} catch {
					entry.stopped = true;
					await clean();
					return refuse();
				}
			});
		return Object.freeze({
			write: (bytes: Uint8Array, signal: AbortSignal) =>
				step(() => entry.writer.write(bytes, signal)),
			commit: (signal: AbortSignal, message?: JsonMemberMessage) =>
				step(async () => {
					const blob = await entry.writer.commit(signal, message);
					// An abort that overtook this step has already removed the object.
					if (entry.stopped) refuse();
					writers.delete(entry);
					return blob;
				}),
			abort: () => call(() => discard(entry)),
		});
	};

	const services: NativeMailServices = Object.freeze({
		database,
		events,
		accounts,
		jobs,
		metadata,
		raw,
		parsed,
		cursors,
		pages: new NativeSyncPages(database, metadata, cursors, jobs),
		engine: new NativeSyncEngine(database, accounts, jobs, cursors, clock, metadata),
		ingestor: new NativeMailIngestor(database, parsed, contacts),
		chat,
		openRawWriter: (account: MetadataAccountRef, limits: RawWriteLimits = {}) =>
			call(async () => {
				const ref = fields(account, ACCOUNT_FIELDS) as unknown as MetadataAccountRef;
				const bounds = fields(limits, [], ["maxBytes", "ttlMs"]) as RawWriteLimits;
				await clean();
				if (phase !== "open") refuse();
				assertHubSessionAdmission(session);
				const entry: OpenWriter = {
					writer: write.call(database, (scope) =>
						begin.call(raw, scope, ref, bounds),
					) as JsonMemberWriter,
					endsAt: clock.monotonicMs() + RAW_CONTENT_STAGING_MS,
					stopped: false,
				};
				writers.add(entry);
				void track(search());
				return guarded(entry);
			}),
	});

	const beginClose = (): void => {
		if (phase === "closed") return;
		phase = "closing";
		retire.call(chat);
	};
	const close = (): Promise<void> => {
		beginClose();
		if (phase === "closed") return Promise.resolve();
		if (closing) return closing;
		const task = (async () => {
			// The caller may still be inside a transaction, where no cleanup can start.
			await Promise.resolve();
			await Promise.allSettled([...writers].map(leave));
			await Promise.allSettled([...calls]);
			if (writers.size > 0) refuse();
			phase = "closed";
		})();
		closing = task;
		void task.catch(() => {
			if (closing === task) closing = undefined;
		});
		return task;
	};
	return Object.freeze({
		get(): NativeMailServices {
			if (phase !== "open") refuse();
			if (!used) {
				used = true;
				void track(clean().then(search));
			}
			return services;
		},
		beginClose,
		close,
	});
}

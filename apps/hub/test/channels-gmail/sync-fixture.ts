import type { SyncPage } from "@draftyak/protocol/channel-v1";
import type { EmailMessageChange, NormalizedChange } from "@draftyak/protocol/normalized-change";
import type { GmailBodies, GmailBodiesOptions } from "../../src/channels/gmail/body.ts";
import type { GmailSyncState } from "../../src/channels/gmail/cursor.ts";
import type {
	GmailBodyCall,
	GmailChannelCall,
	GmailChannelPort,
	GmailChannelReply,
	GmailSyncServices,
} from "../../src/channels/gmail/sync-binding.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ emailMessage, fixture },
	{ gmailSyncServices },
	{ readGmailSyncState },
	bodyModule,
	{ NativeMailIngestor },
	{ NativeParsedStore },
	{ NativeRawStore, RAW_CONTENT_MIGRATIONS },
] = await Promise.all([
	import("../sync/apply-fixture.ts"),
	import("../../src/channels/gmail/sync-binding.ts"),
	import("../../src/channels/gmail/cursor.ts"),
	import("../../src/channels/gmail/body.ts"),
	import("../../src/content/ingest.ts"),
	import("../../src/sync/parsed.ts"),
	import("../../src/sync/raw-store.ts"),
]);

export const NOW = 1_700_000_000_000;
export const DAY_MS = 86_400_000;

export type SyncCall = Parameters<GmailChannelPort["sync"]>[0];
type Reply = GmailChannelReply | Promise<GmailChannelReply>;
type Answer<T> = Reply | ((call: T) => Reply);

/** The hub fixture's two clocks, moved together with every wait a test releases. */
export class MailboxClock extends FakeClock {
	readonly #shared: { wall: number; monotonic: number };
	constructor(shared: { wall: number; monotonic: number }) {
		super(NOW, 50_000);
		this.#shared = shared;
		this.#follow();
	}
	#follow(): void {
		this.#shared.wall = this.wall;
		this.#shared.monotonic = this.mono;
	}
	override advance(ms: number): void {
		super.advance(ms);
		this.#follow();
	}
	setWall(wall: number): void {
		this.wall = wall;
		this.#follow();
	}
}

export function mail(id: number, overrides: Partial<EmailMessageChange> = {}): EmailMessageChange {
	return emailMessage(`DYTEST-m${id}`, {
		threadId: `DYTEST-t${id}`,
		internalDate: NOW - id * 60_000,
		...overrides,
	});
}

export function page(
	cursor: string,
	changes: readonly NormalizedChange[] = [],
	more = false,
): SyncPage {
	return { changes, cursor, more } as SyncPage;
}

export const reply = (value: unknown, units = 2): GmailChannelReply => ({
	kind: "result",
	value,
	units,
});
export const refusal = (
	code: Extract<GmailChannelReply, { kind: "error" }>["error"]["code"],
	retryAfterMs?: number,
): GmailChannelReply => ({
	kind: "error",
	error: { code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
	units: 2,
});

/** The body tool's answer for a message Gmail still has, saved through the call's own writer. */
export const body =
	(
		overrides: Partial<EmailMessageChange> = {},
		raw: Uint8Array = Buffer.from("DYTEST raw"),
		units = 80,
	) =>
	async (call: GmailBodyCall): Promise<GmailChannelReply> => {
		const writer = call.openRaw();
		await writer.write(raw, call.signal);
		const { providerId } = call.message;
		const saved = await writer.commit(call.signal);
		const message = { ...emailMessage(providerId), internalDate: NOW, ...overrides, raw: saved };
		return reply({ message }, units);
	};

export interface Mailbox {
	readonly f: NativeApplyFixture;
	readonly clock: MailboxClock;
	services: GmailSyncServices;
	/** Every call made, and the answers still to give, in order. */
	readonly calls: SyncCall[];
	readonly answers: Answer<SyncCall>[];
	readonly bodyCalls: GmailBodyCall[];
	readonly bodyAnswers: Answer<GmailBodyCall>[];
	ref(overrides?: Partial<MetadataAccountRef>): MetadataAccountRef;
	checkpoint(): { cursor: string | null; revision: number };
	messages(): readonly { id: string; providerId: string; labelIds: readonly string[] }[];
	state(): GmailSyncState;
	rows<T>(sql: string, bindings?: readonly (string | number)[]): T[];
	/** Replaces every in-memory service, as a new process on the same file would. */
	restart(): Promise<void>;
}

export async function mailbox(
	opened: NativeApplyFixture[],
	options: { historyLimitDays?: number; bodies?: boolean } = {},
): Promise<Mailbox> {
	const f = await fixture(options.bodies ? RAW_CONTENT_MIGRATIONS : undefined);
	opened.push(f);
	const clock = new MailboxClock(f.clock);
	if (options.historyLimitDays !== undefined) {
		const { historyLimitDays } = options;
		const changed = f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, historyLimitDays }, f.generation),
		);
		f.generation = changed.generation;
		f.account = { ...f.account, historyLimitDays };
	}
	const calls: SyncCall[] = [];
	const answers: Answer<SyncCall>[] = [];
	const bodyCalls: GmailBodyCall[] = [];
	const bodyAnswers: Answer<GmailBodyCall>[] = [];
	const take = <T>(call: T, made: T[], left: Answer<T>[]): Promise<GmailChannelReply> => {
		made.push(call);
		const answer = left.shift();
		if (answer === undefined) throw new Error("No scripted answer is left");
		return Promise.resolve(typeof answer === "function" ? answer(call) : answer);
	};
	const channel: GmailChannelPort = {
		sync: (call) => take(call, calls, answers),
		body: (call) => take(call, bodyCalls, bodyAnswers),
	};
	const build = () =>
		gmailSyncServices({
			database: f.database,
			accounts: f.accounts,
			devices: f.devices,
			jobs: f.jobs,
			metadata: f.model,
			clock,
			channel,
		});
	const box: Mailbox = {
		f,
		clock,
		services: build(),
		calls,
		answers,
		bodyCalls,
		bodyAnswers,
		ref: (overrides = {}) => f.ref(overrides),
		checkpoint: () => f.database.write((scope) => f.model.checkpoint(scope, f.ref())),
		messages: () => f.database.write((scope) => f.model.messages(scope, f.ref())),
		state: () =>
			f.store.read((sql) =>
				readGmailSyncState(sql, {
					accountId: f.account.id,
					userId: f.account.userId,
					generation: f.generation,
				}),
			),
		rows: (sql, bindings = []) => f.store.read((db) => db.all(sql, bindings)),
		async restart() {
			await f.reopen();
			box.services = build();
		},
	};
	return box;
}

/** The stores a body goes through in a mailbox opened with `bodies`, and the real mail reader. */
export function bodyStores({
	clock,
	f,
}: Mailbox): Pick<GmailBodiesOptions, "ingestor" | "parsed" | "raw"> {
	const raw = new NativeRawStore(f.database, f.accounts, f.devices, clock);
	const parsed = new NativeParsedStore(f.database, f.accounts, f.devices, f.jobs, f.model, raw);
	return { raw, parsed, ingestor: new NativeMailIngestor(f.database, parsed) };
}

export function gmailBodies(
	box: Mailbox,
	options: Pick<GmailBodiesOptions, "keepDays" | "wake"> = {},
): GmailBodies {
	return new bodyModule.GmailBodies({ services: box.services, ...bodyStores(box), ...options });
}

/** A plugin call that stays open until the test ends it. */
export function held(): {
	answer: (call: GmailChannelCall) => Promise<GmailChannelReply>;
	end: (value: GmailChannelReply) => void;
	signal: () => AbortSignal | undefined;
} {
	const { promise, resolve } = Promise.withResolvers<GmailChannelReply>();
	let signal: AbortSignal | undefined;
	return {
		answer: (call) => {
			signal = call.signal;
			return promise;
		},
		end: resolve,
		signal: () => signal,
	};
}

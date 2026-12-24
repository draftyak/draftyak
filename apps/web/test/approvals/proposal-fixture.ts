import { setImmediate as settle } from "node:timers/promises";
import type { SendReview } from "@draftyak/protocol/device-api";
import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem, type OutboxState } from "@draftyak/protocol/entities/outbox";
import { flagsHash } from "@draftyak/protocol/flags";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type { OutboxPage } from "@draftyak/protocol/inbox-api";
import { contentHash, type SendSnapshotV1 } from "@draftyak/protocol/snapshot";
import {
	createReviewController,
	type ReviewController,
} from "../../src/approvals/review-controller.ts";

export const id = (sequence: number): string => String(sequence).padStart(26, "0");
export const ACCOUNT_A: string = id(9001);
export const ACCOUNT_B: string = id(9002);
export const OWNER: string = id(9003);
export const NOT_BEFORE: number = Date.UTC(2030, 0, 15, 17, 45);
export const RUNNING: SchedulingStatus = Object.freeze({
	mode: "service",
	scheduler: "running",
	syncPaused: false,
});

export function account(accountId: string = ACCOUNT_A, alias = "dytest-work"): Account {
	return Account.parse({
		id: accountId,
		userId: OWNER,
		alias,
		channel: "email",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1,
		pluginInstanceId: id(9004),
		address: "owner@example.invalid",
	});
}

type Email = Extract<SendSnapshotV1, { kind: "email" }>;
export interface Words {
	readonly accountId?: string;
	readonly to?: readonly string[];
	readonly subject?: string;
	readonly text?: string;
	readonly schedule?: SendSnapshotV1["schedule"];
}

/** The frozen content of one synthetic proposal, with the ids that belong to its number. */
export function frozen(sequence: number, words: Words = {}): Email {
	return {
		v: 1,
		hub: "c".repeat(64),
		epoch: 1,
		outbox: id(sequence),
		account: words.accountId ?? ACCOUNT_A,
		conversation: null,
		kind: "email",
		email: {
			from: "owner@example.invalid",
			to: words.to ?? ["recipient@example.invalid"],
			cc: [],
			bcc: [],
			subject: words.subject ?? `Subject ${sequence}`,
			references: [],
		},
		body: { text: words.text ?? `Body ${sequence}`, footer: "" },
		attachments: [],
		schedule: words.schedule ?? { kind: "now" },
		source: { draft: id(1000 + sequence), rev: 2, authors: [{ kind: "owner", id: OWNER }] },
	};
}

const APPROVED: ReadonlySet<OutboxState> = new Set<OutboxState>([
	"APPROVED",
	"SCHEDULED",
	"SENDING",
	"RETRY_WAIT",
	"UNKNOWN",
	"SENT",
	"FAILED",
	"NEEDS_REAPPROVAL",
]);

/** As the hub stores them: an approved send has both times, whether or not its time was chosen. */
function timesOf(state: OutboxState): { notBefore: number | null; deliverBy: number | null } {
	if (!APPROVED.has(state)) return { notBefore: null, deliverBy: null };
	const notBefore = state === "SCHEDULED" ? NOT_BEFORE : NOT_BEFORE - 90_000;
	return { notBefore, deliverBy: notBefore + 900_000 };
}

export function proposal(
	sequence: number,
	overrides: Readonly<Record<string, unknown>> = {},
	words: Words = {},
): OutboxItem {
	const snapshot = frozen(sequence, words);
	const state = (overrides.state ?? "PENDING_APPROVAL") as OutboxState;
	return OutboxItem.parse({
		id: snapshot.outbox,
		accountId: snapshot.account,
		draftId: snapshot.source.draft,
		rev: snapshot.source.rev,
		proposedBy: { kind: "owner", id: OWNER },
		contentHash: contentHash(snapshot),
		flagsHash: flagsHash([]),
		...timesOf(state),
		requiredApprovals: 1,
		createdAt: NOT_BEFORE - 120_000,
		updatedAt: NOT_BEFORE - 60_000,
		state,
		stateReason: state === "NEEDS_REAPPROVAL" ? "missed" : null,
		...overrides,
	});
}

export function reviewOf(item: OutboxItem, words: Words = {}): SendReview {
	const snapshot = frozen(Number(item.id), { accountId: item.accountId, ...words });
	return {
		id: item.id,
		snapshot,
		contentHash: contentHash(snapshot),
		flags: [],
		flagsHash: flagsHash([]),
		state: item.state,
		stateReason: item.stateReason,
		requiredUsers: [OWNER],
		expiresAt: NOT_BEFORE,
	};
}

/** Newest first, as the hub sends a page. */
export function page(
	items: readonly OutboxItem[],
	more = false,
	accountId: string = ACCOUNT_A,
): OutboxPage {
	return { accountId, items: [...items], nextBefore: more ? (items.at(-1)?.id ?? null) : null };
}

export interface Pending<Value> {
	readonly key: string;
	readonly signal: AbortSignal;
	readonly settled: boolean;
	resolve(value: Value): void;
	reject(reason?: unknown): void;
}

/** Requests that a test answers by hand. */
export class Requests<Value> {
	readonly all: Pending<Value>[] = [];

	/** The most requests that were ever open together. */
	peak = 0;

	get open(): Pending<Value>[] {
		return this.all.filter((request) => !request.settled);
	}

	get keys(): string[] {
		return this.all.map((request) => request.key);
	}

	add(key: string, signal: AbortSignal): Promise<Value> {
		const { promise, resolve, reject } = Promise.withResolvers<Value>();
		let settled = false;
		this.all.push({
			key,
			signal,
			get settled() {
				return settled;
			},
			resolve(value) {
				settled = true;
				resolve(value);
			},
			reject(reason = new Error("DYTEST refused")) {
				settled = true;
				reject(reason);
			},
		});
		this.peak = Math.max(this.peak, this.open.length);
		return promise;
	}

	/** The oldest request that still waits for its answer. */
	next(): Pending<Value> {
		const [request] = this.open;
		if (request === undefined) throw new Error("DYTEST expected an open request");
		return request;
	}
}

export interface Harness {
	readonly controller: ReviewController;
	readonly pages: Requests<OutboxPage>;
	readonly reviews: Requests<SendReview>;
	readonly statuses: Requests<SchedulingStatus>;
	/** Closes the controller and ends what is still open. */
	end(): Promise<void>;
}

/** The real controller over a hub that answers by hand. */
export function reviewHarness(): Harness {
	const pages = new Requests<OutboxPage>();
	const reviews = new Requests<SendReview>();
	const statuses = new Requests<SchedulingStatus>();
	const controller = createReviewController({
		client: {
			pageOutboxItems: (accountId, before = null, options) =>
				pages.add(`${accountId} ${before}`, options?.signal ?? new AbortController().signal),
		},
		readReview: (outboxId, signal) => reviews.add(outboxId, signal),
		readScheduling: (signal) => statuses.add("status", signal),
	});
	return {
		controller,
		pages,
		reviews,
		statuses,
		async end() {
			const closing = controller.close();
			await settle();
			for (const { open } of [pages, reviews, statuses]) for (const each of open) each.reject();
			await closing;
		},
	};
}

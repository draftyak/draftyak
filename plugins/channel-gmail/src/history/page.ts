import { types } from "node:util";
import { MAX_CHANGES, ProviderId } from "@draftyak/protocol/normalized-change";

export interface HistoryOptions {
	readonly startHistoryId: string;
	readonly pageToken?: string;
	readonly seenPageTokens?: readonly string[];
	/** How far earlier pages got in the first record. */
	readonly part?: HistoryPart;
	/** How many messages to read at most, if there is no room for fifty. */
	readonly reads?: number;
}
/** A record that names more messages than a page may hold is taken in parts, by message id. */
export interface HistoryPart {
	readonly record: string;
	/** The last message that has been taken from it. */
	readonly done: string;
}
export interface HistoryEntry {
	readonly providerId: string;
	readonly threadId: string;
	readonly kind: "message" | "labels" | "deleted";
	/** The last record that says what has changed. One that only names the message needn't count. */
	readonly historyId: string | null;
	/** All labels of a message that is only relabelled, if its record has them. */
	readonly labelIds?: readonly string[];
}
/** Provider DATA and hydration requirements; neither a checkpoint nor scan authority. */
export interface HistoryPagePlan {
	readonly historyId: string;
	/** Null as well when the rest of a page is left for the next one. */
	readonly nextPageToken: string | null;
	readonly more: boolean;
	/** The history ID of the last record taken as a whole, or null if there is none. */
	readonly lastId: string | null;
	/** Set when the page ends within its first record. */
	readonly part: HistoryPart | null;
	/** How many records the answer holds, taken or not. */
	readonly records: number;
	/** The messages to read, in the order in which the records need them. */
	readonly metadataIds: readonly string[];
	readonly entries: readonly HistoryEntry[];
}

export class GmailHistoryError extends Error {
	override name = "GmailHistoryError";
	readonly code = "GMAIL_HISTORY_INVALID";
	constructor() {
		super("GMAIL_HISTORY_INVALID");
	}
}
/** @internal One record is larger than a page may be, so asking for fewer doesn't help. */
export class GmailRecordTooLargeError extends GmailHistoryError {}

/** @internal The most records a page is asked for, and the most messages it reads for them. */
export const HISTORY_PAGE_SIZE = 50;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_NODES = 20_000;
const MAX_DEPTH = 16;
const MAX_TOKENS = 128;
const MAX_TOKEN_BYTES = 2_048;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
/** No listing names mail with one of these, so mail that loses one may be new to its reader. */
const UNLISTED: ReadonlySet<string> = new Set(["SPAM", "TRASH"]);
const recordKeys: readonly string[] = [
	"id",
	"messages",
	"messagesAdded",
	"messagesDeleted",
	"labelsAdded",
	"labelsRemoved",
];

/** @internal Fixed refusal shared by the two pure DATA modules. */
export function invalidHistory(): never {
	throw new GmailHistoryError();
}

interface CopySize {
	nodes: number;
	bytes: number;
}
interface RecordChange {
	readonly threadId: string;
	message: boolean;
	returned: boolean;
	labels: boolean;
	deleted: boolean;
	/** All labels of the message, or null if the record doesn't have them. */
	labelIds: readonly string[] | null;
}
const tooLarge = ({ nodes, bytes }: CopySize): boolean => nodes > MAX_NODES || bytes > MAX_BYTES;

/** @internal Snapshot before parsing, without caller accessors, iterators or proxy hooks. */
export function copyHistoryData(input: unknown): unknown {
	return copyPart({ nodes: 0, bytes: 0 }, input, 0);
}

/** All parts of a page count together. An outer copy leaves what it holds to copies of its own. */
function copyPart(size: CopySize, input: unknown, level: number, outer = false): unknown {
	const active = new Set<object>();
	const charge = (amount: number): void => {
		size.bytes += amount;
		if (tooLarge(size)) invalidHistory();
	};
	const inner = (value: unknown, depth: number): unknown => (outer ? value : copy(value, depth));
	function copy(value: unknown, depth: number): unknown {
		size.nodes++;
		if (tooLarge(size) || depth > MAX_DEPTH) invalidHistory();
		if (value === null || value === undefined || typeof value === "boolean") {
			charge(value === undefined ? 9 : value === false ? 5 : 4);
			return value;
		}
		if (typeof value === "string") {
			charge(Buffer.byteLength(JSON.stringify(value), "utf8"));
			return value;
		}
		if (typeof value === "number") {
			if (!Number.isFinite(value)) invalidHistory();
			charge(Buffer.byteLength(JSON.stringify(value), "utf8"));
			return value;
		}
		if (typeof value !== "object" || types.isProxy(value) || active.has(value)) invalidHistory();
		const array = Array.isArray(value);
		const prototype = Object.getPrototypeOf(value);
		if (
			array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
		)
			invalidHistory();
		const keys = Reflect.ownKeys(value);
		// So long a list counts as too large, like a page with as many values.
		if (keys.length > MAX_NODES) size.nodes += keys.length;
		if (tooLarge(size) || keys.some((key) => typeof key !== "string")) invalidHistory();
		const descriptors = Object.getOwnPropertyDescriptors(value);
		active.add(value);
		try {
			charge(2);
			if (array) {
				const length = descriptors.length?.value;
				if (
					!Number.isSafeInteger(length) ||
					length < 0 ||
					length > MAX_NODES ||
					keys.length !== length + 1
				)
					invalidHistory();
				const result: unknown[] = [];
				for (let index = 0; index < length; index++) {
					const descriptor = descriptors[String(index)];
					if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
						invalidHistory();
					if (index > 0) charge(1);
					result.push(inner(descriptor.value, depth + 1));
				}
				return result;
			}
			const result: Record<string, unknown> = Object.create(null);
			let first = true;
			for (const key of keys as string[]) {
				const descriptor = descriptors[key];
				if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
					invalidHistory();
				charge(Buffer.byteLength(JSON.stringify(key), "utf8") + (first ? 1 : 2));
				first = false;
				result[key] = inner(descriptor.value, depth + 1);
			}
			return result;
		} finally {
			active.delete(value);
		}
	}
	try {
		return copy(input, level);
	} catch {
		throw new GmailHistoryError();
	}
}

/** @internal Use only after copyHistoryData, which removes caller behavior. */
export function historyRecord(
	value: unknown,
	allowed?: readonly string[],
): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalidHistory();
	const result = value as Record<string, unknown>;
	if (allowed && Object.keys(result).some((key) => !allowed.includes(key))) invalidHistory();
	return result;
}

/** @internal Canonical provider uint64 DATA, never a JavaScript number. */
export function historyDecimal(value: unknown): string {
	if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) invalidHistory();
	if (BigInt(value) > MAX_UINT64) invalidHistory();
	return value;
}

/** @internal The merged contract owns provider-id and label bounds. */
export function historyProviderId(value: unknown): string {
	const parsed = ProviderId.safeParse(value);
	if (!parsed.success) invalidHistory();
	return parsed.data;
}

/** @internal Label arrays are complete only when explicitly supplied as metadata. */
export function historyLabels(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 256) invalidHistory();
	const labels = value.map(historyProviderId);
	if (new Set(labels).size !== labels.length) invalidHistory();
	return labels;
}

function token(value: unknown): string {
	if (typeof value !== "string" || !/^[!-~]+$/.test(value) || value.length > MAX_TOKEN_BYTES)
		invalidHistory();
	return value;
}
/** Google leaves out an empty list. */
function list(value: unknown, most: number = MAX_NODES): unknown[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > most) invalidHistory();
	return value;
}
function historyPart(value: unknown): HistoryPart {
	const { done, record } = historyRecord(value, ["record", "done"]);
	return Object.freeze({ record: historyDecimal(record), done: historyProviderId(done) });
}
function reference(value: unknown): {
	providerId: string;
	threadId: string;
	labelIds: string[] | null;
} {
	const data = historyRecord(value);
	const providerId = historyProviderId(data.id),
		threadId = historyProviderId(data.threadId);
	const labelIds = data.labelIds === undefined ? null : historyLabels(data.labelIds);
	if (data.historyId !== undefined) historyDecimal(data.historyId);
	return { providerId, threadId, labelIds };
}
const sameLabels = (left: readonly string[] | null, right: readonly string[] | null): boolean =>
	left?.length === right?.length && (left ?? []).every((label) => right?.includes(label));

/** @internal Only the message itself has its date, and its labels when the record leaves them out. */
export function mustRead({ kind, labelIds }: HistoryEntry): boolean {
	return kind === "message" || (kind === "labels" && labelIds === undefined);
}

function readLimit(value: unknown): number {
	if (value === undefined) return HISTORY_PAGE_SIZE;
	if (typeof value !== "number" || !Number.isInteger(value)) invalidHistory();
	if (value < 1 || value > HISTORY_PAGE_SIZE) invalidHistory();
	return value;
}
/** As many messages of one record as a page may name and read. */
function firstPart(entries: readonly HistoryEntry[], most: number): readonly HistoryEntry[] {
	let reads = 0;
	const end = entries.findIndex(
		(entry, index) => index === MAX_CHANGES || (mustRead(entry) && ++reads > most),
	);
	return entries.slice(0, end);
}

export function decodeHistoryPage(wire: unknown, options: HistoryOptions): HistoryPagePlan {
	try {
		const size: CopySize = { nodes: 0, bytes: 0 };
		const settings = historyRecord(copyPart(size, options, 1), [
			"startHistoryId",
			"pageToken",
			"seenPageTokens",
			"part",
			"reads",
		]);
		const start = historyDecimal(settings.startHistoryId);
		const begun = settings.part === undefined ? null : historyPart(settings.part);
		const most = readLimit(settings.reads);
		const used = new Set<string>();
		if (settings.pageToken !== undefined) used.add(token(settings.pageToken));
		if (settings.seenPageTokens !== undefined) {
			if (!Array.isArray(settings.seenPageTokens) || settings.seenPageTokens.length > MAX_TOKENS)
				invalidHistory();
			for (const previous of settings.seenPageTokens) used.add(token(previous));
		}
		// Google adds members without notice, so what isn't known here is passed over.
		const { history, ...members } = historyRecord(copyPart(size, wire, 1, true));
		const page = historyRecord(copyPart(size, members, 1));
		const historyId = historyDecimal(page.historyId);
		if (BigInt(historyId) < BigInt(start)) invalidHistory();
		const nextPageToken = page.nextPageToken === undefined ? null : token(page.nextPageToken);
		if (nextPageToken !== null && used.has(nextPageToken)) invalidHistory();
		const records = list(copyPart(size, history, 2, true), MAX_CHANGES);
		const state = new Map<string, HistoryEntry>();
		const threads = new Map<string, string>();
		let previous = BigInt(start),
			logicalReferences = 0,
			lastId: string | null = null,
			part = begun,
			reads = new Set<string>(),
			cut = false;
		for (const record of records) {
			let copied: unknown;
			try {
				copied = copyPart(size, record, 3);
			} catch (error) {
				if (!tooLarge(size)) throw error;
				if (lastId === null) throw new GmailRecordTooLargeError();
				cut = true;
				break;
			}
			const data = historyRecord(copied);
			const id = historyDecimal(data.id),
				numeric = BigInt(id);
			if (numeric <= previous || numeric > BigInt(historyId)) invalidHistory();
			previous = numeric;
			const changes = new Map<string, RecordChange>();
			for (const family of [
				"messagesAdded",
				"messagesDeleted",
				"labelsAdded",
				"labelsRemoved",
			] as const) {
				for (const entry of list(data[family])) {
					const item = historyRecord(entry);
					const ref = reference(item.message);
					const labels = family.startsWith("labels") ? historyLabels(item.labelIds) : [];
					const change = changes.get(ref.providerId) ?? {
						threadId: ref.threadId,
						message: false,
						returned: false,
						labels: false,
						deleted: false,
						labelIds: ref.labelIds,
					};
					if (
						change.threadId !== ref.threadId ||
						(threads.has(ref.providerId) && threads.get(ref.providerId) !== ref.threadId)
					)
						invalidHistory();
					threads.set(ref.providerId, ref.threadId);
					if (!sameLabels(change.labelIds, ref.labelIds)) change.labelIds = null;
					if (family === "messagesAdded") change.message = true;
					else if (family === "messagesDeleted") change.deleted = true;
					else change.labels = true;
					if (family === "labelsRemoved" && labels.some((label) => UNLISTED.has(label)))
						change.returned = true;
					changes.set(ref.providerId, change);
				}
			}
			const named = list(data.messages).map(reference);
			if (
				changes.size + named.length === 0 &&
				Object.keys(data).every((key) => recordKeys.includes(key))
			)
				invalidHistory();
			// Google deletes a message for good, so only an explicit addition brings it back.
			for (const [providerId, { deleted, message }] of changes)
				if (!deleted && !message && state.get(providerId)?.kind === "deleted")
					changes.delete(providerId);
			for (const { providerId, threadId } of named) {
				if ((threads.get(providerId) ?? threadId) !== threadId) invalidHistory();
				threads.set(providerId, threadId);
				if (changes.has(providerId) || state.get(providerId)?.kind === "deleted") continue;
				// Google may name a message without saying what has changed, so all of it is read again.
				changes.set(providerId, {
					threadId,
					message: false,
					returned: true,
					labels: false,
					deleted: false,
					labelIds: null,
				});
			}
			const settled = [...changes.keys()].sort().map((providerId): HistoryEntry => {
				const change = changes.get(providerId) ?? invalidHistory();
				const { deleted, labelIds, labels, message, returned, threadId } = change;
				const old = state.get(providerId);
				const historyId = message || labels || deleted ? id : (old?.historyId ?? null);
				if (deleted) return { providerId, threadId, kind: "deleted", historyId };
				if (message || returned || old?.kind === "message")
					return { providerId, threadId, kind: "message", historyId };
				const known = labelIds === null ? {} : { labelIds: Object.freeze(labelIds) };
				return { providerId, threadId, kind: "labels", historyId, ...known };
			});
			const left =
				lastId === null && begun?.record === id
					? settled.filter(({ providerId }) => providerId > begun.done)
					: settled;
			const needed = new Set(reads);
			for (const entry of left)
				if (mustRead(entry)) needed.add(entry.providerId);
				else needed.delete(entry.providerId);
			cut = needed.size > most || logicalReferences + left.length > MAX_CHANGES;
			// The next page starts after the last record that was taken.
			if (cut && lastId !== null) break;
			const taken = cut ? firstPart(left, most) : left;
			for (const entry of taken) {
				// Reinsert so output follows the last relevant record, then canonical id order.
				state.delete(entry.providerId);
				state.set(entry.providerId, Object.freeze(entry));
			}
			if (cut) {
				part = { record: id, done: taken.at(-1)?.providerId ?? invalidHistory() };
				reads = new Set(taken.filter(mustRead).map((entry) => entry.providerId));
				break;
			}
			reads = needed;
			lastId = id;
			part = null;
			logicalReferences += left.length;
		}
		const more = cut || nextPageToken !== null;
		const entries = Object.freeze([...state.values()]);
		return Object.freeze({
			historyId,
			nextPageToken: cut ? null : nextPageToken,
			more,
			lastId,
			part: more && part !== null ? Object.freeze(part) : null,
			records: records.length,
			metadataIds: Object.freeze([...reads]),
			entries,
		});
	} catch (error) {
		if (error instanceof GmailRecordTooLargeError) throw error;
		throw new GmailHistoryError();
	}
}

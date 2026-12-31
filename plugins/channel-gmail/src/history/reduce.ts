import {
	type PluginChange as Change,
	MAX_CHANGES,
	PluginChange,
} from "@draftyak/protocol/normalized-change";
import { decodeGmailMetadata } from "../decode.ts";
import {
	copyHistoryData,
	decodeHistoryPage,
	GmailHistoryError,
	type HistoryOptions,
	type HistoryPart,
	historyDecimal,
	historyProviderId,
	historyRecord,
	invalidHistory,
	mustRead,
} from "./page.ts";

export interface HistoryReduction {
	readonly changes: readonly Change[];
	readonly historyId: string;
	/** Null as well when the rest of a page is left for the next one. */
	readonly nextPageToken: string | null;
	readonly more: boolean;
	/** The history ID of the last record taken as a whole, or null if there is none. */
	readonly lastId: string | null;
	/** Set when the page ends within its first record. */
	readonly part: HistoryPart | null;
}

/**
 * Bounded provider DATA only; raw bodies, direction, account and source authority are absent.
 * `missing` names the messages that the provider no longer had when their metadata was asked for.
 */
export function reduceHistoryPage(
	wire: unknown,
	metadata: unknown,
	options: HistoryOptions,
	missing: readonly string[] = [],
): HistoryReduction {
	try {
		// The page and what was read for it are limited apart, so neither leaves the other without room.
		const plan = decodeHistoryPage(wire, options);
		const input = historyRecord(copyHistoryData({ metadata, missing }));
		if (!Array.isArray(input.metadata) || input.metadata.length > MAX_CHANGES) invalidHistory();
		if (!Array.isArray(input.missing)) invalidHistory();
		const gone = new Set(input.missing.map(historyProviderId));
		const needed = new Map(
			plan.entries
				.filter((entry) => mustRead(entry) && !gone.has(entry.providerId))
				.map((entry) => [entry.providerId, entry]),
		);
		if (needed.size + gone.size !== plan.metadataIds.length) invalidHistory();
		const found = new Map<
			string,
			{ threadId: string; labels: readonly string[]; internalDate?: number; sizeBytes?: number }
		>();
		for (const item of input.metadata) {
			const data = decodeGmailMetadata(item);
			const id = data.providerId,
				threadId = data.threadId;
			const entry = needed.get(id);
			if (!entry || found.has(id) || threadId !== entry.threadId) invalidHistory();
			const labels = data.labelIds;
			const internalDate = data.internalDate;
			if (entry.kind === "message" && internalDate === undefined) invalidHistory();
			if (
				data.historyId !== undefined &&
				entry.historyId !== null &&
				BigInt(historyDecimal(data.historyId)) < BigInt(entry.historyId)
			)
				invalidHistory();
			const sizeBytes = data.sizeBytes;
			found.set(id, {
				threadId,
				labels,
				...(internalDate === undefined ? {} : { internalDate }),
				...(sizeBytes === undefined ? {} : { sizeBytes }),
			});
		}
		if (found.size !== needed.size) invalidHistory();
		const changes: Change[] = [];
		for (const entry of plan.entries) {
			let value: unknown;
			if (entry.kind === "deleted" || gone.has(entry.providerId))
				value = { kind: "email.deleted", providerId: entry.providerId };
			else {
				const message = found.get(entry.providerId);
				const labelIds = entry.labelIds ?? message?.labels ?? invalidHistory();
				value =
					entry.kind === "message"
						? {
								kind: "email.message",
								providerId: entry.providerId,
								threadId: entry.threadId,
								internalDate: message?.internalDate,
								labelIds,
								...(message?.sizeBytes === undefined ? {} : { sizeBytes: message.sizeBytes }),
							}
						: {
								kind: "email.labels",
								providerId: entry.providerId,
								threadId: entry.threadId,
								labelIds,
							};
			}
			const parsed = PluginChange.safeParse(value);
			if (!parsed.success) invalidHistory();
			if (parsed.data.kind === "email.message" || parsed.data.kind === "email.labels")
				Object.freeze(parsed.data.labelIds);
			changes.push(Object.freeze(parsed.data));
		}
		return Object.freeze({
			changes: Object.freeze(changes),
			historyId: plan.historyId,
			nextPageToken: plan.nextPageToken,
			more: plan.more,
			lastId: plan.lastId,
			part: plan.part,
		});
	} catch {
		throw new GmailHistoryError();
	}
}

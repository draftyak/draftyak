import { gmailLimit, limitTextSignal } from "@draftyak/gmail-mutations";
import { parseStrict } from "@draftyak/protocol/jcs";
import { MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import { GMAIL_API_BASE, GMAIL_JSON_MAX_CHUNKS, gmailMessageUrl } from "../boundary.ts";
import {
	copyHistoryData,
	decodeHistoryPage,
	GmailRecordTooLargeError,
	HISTORY_PAGE_SIZE,
	type HistoryOptions,
	type HistoryPagePlan,
	historyDecimal,
	historyRecord,
} from "./page.ts";
import { type HistoryReduction, reduceHistoryPage } from "./reduce.ts";

const MAX_BYTES = 4 * 1024 * 1024;
/** What a message takes at most, with every label that it may have. */
const MESSAGE_BYTES = 10_000;
/** What Google charges for a list of changes and for a message, in its units. */
const HISTORY_UNITS = 2;
const MESSAGE_UNITS = 20;
/** The price that the hub plans for. A page that asks for its changes again reads less. */
const PAGE_UNITS = HISTORY_UNITS + HISTORY_PAGE_SIZE * MESSAGE_UNITS;
/** A slow connection gets a shorter page instead of none before the host gives up. */
const PAGE_MS = 60_000;

/** What a page may still cost, and when its time is up. */
interface Allowance {
	units: number;
	readonly end: number;
}

/** An answer that is larger than what is left of the page's limit. */
class AnswerTooLarge extends PluginError {
	constructor() {
		super("QUOTA_EXCEEDED");
	}
}

/** A page that is larger than its limit, with the number of changes it holds or was asked for. */
class PageTooLarge extends Error {
	readonly records: number;
	constructor(records: number) {
		super();
		this.records = records;
	}
}

function live(signal: AbortSignal): void {
	if (signal.aborted) throw new PluginError("TRANSIENT");
}

function cancel(body: ReadableStream<Uint8Array> | null): void {
	try {
		void body?.cancel().catch(() => {});
	} catch {}
}

function captureOptions(options: HistoryOptions): HistoryOptions {
	try {
		const settings = historyRecord(copyHistoryData(options));
		const start = historyDecimal(settings.startHistoryId);
		// This internal sentinel validates options only; it is never returned as provider DATA.
		decodeHistoryPage({ historyId: start }, settings as unknown as HistoryOptions);
		if (Array.isArray(settings.seenPageTokens)) Object.freeze(settings.seenPageTokens);
		return Object.freeze(settings) as unknown as HistoryOptions;
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}

async function jsonBody(
	response: Response,
	signal: AbortSignal,
	budget: { remaining: number },
): Promise<unknown> {
	live(signal);
	if (!response.body) throw new PluginError("TRANSIENT");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let reads = 0;
	let complete = false;
	let rejectAbort: (error: PluginError) => void = () => {};
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject;
	});
	const stop = (): void => {
		try {
			void reader.cancel().catch(() => {});
		} catch {}
		rejectAbort(new PluginError("TRANSIENT"));
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		for (;;) {
			live(signal);
			const chunk = await Promise.race([reader.read(), aborted]);
			live(signal);
			if (chunk.done) {
				complete = true;
				break;
			}
			if (!(chunk.value instanceof Uint8Array)) throw new PluginError("TRANSIENT");
			if (++reads > GMAIL_JSON_MAX_CHUNKS) throw new PluginError("QUOTA_EXCEEDED");
			if (chunk.value.byteLength > budget.remaining) throw new AnswerTooLarge();
			budget.remaining -= chunk.value.byteLength;
			size += chunk.value.byteLength;
			chunks.push(new Uint8Array(chunk.value));
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return parseStrict(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} finally {
		signal.removeEventListener("abort", stop);
		if (!complete) {
			try {
				void reader.cancel().catch(() => {});
			} catch {}
		}
		try {
			reader.releaseLock();
		} catch {}
	}
}

function historyUrl({ pageToken, startHistoryId }: HistoryOptions, records: number): URL {
	const url = new URL(`${GMAIL_API_BASE}/history`);
	url.searchParams.set("startHistoryId", startHistoryId);
	url.searchParams.set("maxResults", String(records));
	if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
	return url;
}

async function readPage(
	context: PluginContext,
	settings: HistoryOptions,
	records: number,
	left: Allowance,
): Promise<HistoryReduction> {
	const signal = context.signal;
	const pageBytes = { remaining: MAX_BYTES };
	let held = records;
	const room = (): boolean =>
		pageBytes.remaining >= MESSAGE_BYTES &&
		left.units >= MESSAGE_UNITS &&
		performance.now() < left.end;
	const get = async (url: URL, history: boolean, budget = pageBytes): Promise<unknown> => {
		live(signal);
		left.units -= history ? HISTORY_UNITS : MESSAGE_UNITS;
		const response = await context.fetch(url, {
			method: "GET",
			redirect: "manual",
			stream: true,
			headers: { accept: "application/json" },
		});
		if (signal.aborted) {
			cancel(response.body);
			throw new PluginError("TRANSIENT");
		}
		if (response.status !== 200) {
			const { status } = response;
			let refusal: unknown;
			try {
				if (status === 403 || status === 429)
					refusal = await jsonBody(response, limitTextSignal(status, signal), budget);
			} catch (error) {
				// Unlike a 403, a 429 names a limit even when its text can't be read.
				if (
					status === 403 &&
					error instanceof PluginError &&
					error.result.code === "QUOTA_EXCEEDED"
				)
					throw new PluginError("QUOTA_EXCEEDED");
			} finally {
				cancel(response.body);
			}
			live(signal);
			const limit = gmailLimit(status, response.headers.get("retry-after"), refusal);
			if (limit)
				throw new PluginError(
					"RATE_LIMITED",
					limit.retryAfterMs === undefined ? {} : { retryAfterMs: limit.retryAfterMs },
				);
			if (status === 404 && history) throw new PluginError("CURSOR_EXPIRED");
			if (status === 404) return undefined;
			if (status === 401) throw new PluginError("AUTH_EXPIRED");
			if (status === 403) throw new PluginError("PERMISSION_DENIED");
			throw new PluginError("TRANSIENT");
		}
		try {
			return await jsonBody(response, signal, budget);
		} catch (error) {
			throw error instanceof AnswerTooLarge ? new PageTooLarge(held) : error;
		}
	};
	/** The messages that Google's history calls deleted further on, as far as there is room to look. */
	const deletedAfter = async (page: HistoryPagePlan): Promise<ReadonlySet<string>> => {
		const ids = new Set<string>();
		let from: HistoryOptions = settings;
		for (let plan = page; ; ) {
			for (const { kind, providerId } of plan.entries) if (kind === "deleted") ids.add(providerId);
			if (plan !== page && !plan.more) return ids;
			if (plan.lastId !== null) from = { startHistoryId: plan.lastId };
			else if (plan.part !== null) from = { startHistoryId: from.startHistoryId, part: plan.part };
			else return ids;
			if (left.units < HISTORY_UNITS || performance.now() >= left.end) return ids;
			const url = historyUrl(from, MAX_CHANGES);
			url.searchParams.set("historyTypes", "messageDeleted");
			plan = decodeHistoryPage(await get(url, true, { remaining: MAX_BYTES }), from);
		}
	};
	try {
		const wire = await get(historyUrl(settings, records), true);
		const read = new Map<string, unknown>();
		let later: ReadonlySet<string> | undefined;
		let reads = HISTORY_PAGE_SIZE;
		for (;;) {
			const options = { ...settings, reads };
			const plan = decodeHistoryPage(wire, options);
			held = plan.records;
			let targets: (readonly [id: string, url: URL])[];
			try {
				targets = plan.metadataIds.map((id) => [id, gmailMessageUrl(id, "minimal")]);
			} catch {
				throw new PluginError("TRANSIENT");
			}
			let known = 0;
			for (const [id, target] of targets) {
				live(signal);
				if (!read.has(id)) {
					if (known > 0 && !room()) break;
					const message = later?.has(id) ? undefined : await get(target, false);
					if (message === undefined) {
						// Google can be late to show a message, so only its history says what is deleted.
						later ??= await deletedAfter(plan);
						if (!later.has(id) && known === 0) throw new PluginError("TRANSIENT");
						if (!later.has(id)) break;
					}
					read.set(id, message);
				}
				known++;
			}
			live(signal);
			if (known === targets.length) {
				const gone = plan.metadataIds.filter((id) => read.get(id) === undefined);
				const metadata = plan.metadataIds.map((id) => read.get(id)).filter((m) => m !== undefined);
				return reduceHistoryPage(wire, metadata, options, gone);
			}
			// The page ends before the first record that needs more than what has been read.
			reads = known;
		}
	} catch (error) {
		if (error instanceof PluginError || error instanceof PageTooLarge) throw error;
		if (error instanceof GmailRecordTooLargeError) throw new PageTooLarge(1);
		throw new PluginError("TRANSIENT");
	}
}

/**
 * Read one provider history page and hydrate only its explicit non-deleted message IDs. A message
 * that Google doesn't have is deleted if its history says so further on. If not, the page ends
 * before it, and is refused once that message comes first.
 */
export async function readHistoryPage(
	context: PluginContext,
	options: HistoryOptions,
): Promise<HistoryReduction> {
	const settings = captureOptions(options);
	const left: Allowance = { units: PAGE_UNITS, end: performance.now() + PAGE_MS };
	let records = HISTORY_PAGE_SIZE;
	for (;;) {
		try {
			return await readPage(context, settings, records, left);
		} catch (error) {
			if (!(error instanceof PageTooLarge)) throw error;
			// An answer may hold more changes than it was asked for.
			const held = Math.min(records, error.records);
			// A single change that is too large can only be passed over by listing the mailbox again.
			if (held <= 1) throw new PluginError("CURSOR_EXPIRED");
			records = Math.max(1, Math.floor(held / 4));
		}
	}
}

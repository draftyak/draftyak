import {
	channelV1,
	type ReconcileResult,
	type ReconcileTarget,
} from "@draftyak/protocol/channel-v1";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import { isGmailSentSearch } from "./boundary.ts";
import { copyHistoryData } from "./history/page.ts";
import {
	fetchGmailBody,
	fetchGmailSentPageData,
	type GmailMessageBody,
	type GmailMessagePageData,
} from "./read.ts";

type EmailTarget = Extract<ReconcileTarget, { readonly kind: "email" }>;
type ListedMessage = GmailMessagePageData["messages"][number];

// Pages of 500: together, a whole day of sending at Google Workspace's daily limit.
const MAX_PAGES = 4;
const MAX_CANDIDATES = 50;
// The host cancels the call after 30 seconds, and a cancelled call reports nothing it found.
const SCAN_MS = 20_000;
// Mail dated this shortly before the attempt may be its own, sent while the host's clock ran ahead.
const CLOCK_SKEW_SECONDS = 300;
const STOPS_SCAN: ReadonlySet<string> = new Set([
	"AUTH_EXPIRED",
	"PERMISSION_DENIED",
	"RATE_LIMITED",
]);

function capture(args: unknown): { attemptAt: number; target: EmailTarget } {
	let input: unknown;
	try {
		input = copyHistoryData(args);
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
	const parsed = channelV1.tools.channel_send_reconcile.input.safeParse(input);
	if (!parsed.success) throw new PluginError("INVALID_INPUT");
	const { attemptAt, target } = parsed.data;
	if (target.kind !== "email") throw new PluginError("UNSUPPORTED");
	return { attemptAt, target };
}

async function listSent(
	context: PluginContext,
	search: string,
	threadId?: string,
): Promise<{ refs: ListedMessage[]; complete: boolean }> {
	const refs = new Map<string, ListedMessage>();
	let pageToken: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const found = await fetchGmailSentPageData(context, search, pageToken);
		for (const ref of found.messages)
			if (threadId === undefined || ref.threadId === threadId) refs.set(ref.providerId, ref);
		pageToken = found.nextPageToken;
		if (pageToken === undefined) return { refs: [...refs.values()], complete: true };
	}
	return { refs: [...refs.values()], complete: false };
}

/** Drafts and mail scheduled in Gmail's own interface were never sent. */
function isSent({ labelIds }: GmailMessageBody): boolean {
	return (
		labelIds.includes("SENT") && !labelIds.includes("DRAFT") && !labelIds.includes("SCHEDULED")
	);
}

async function readSent(
	context: PluginContext,
	call: AbortSignal,
	refs: readonly ListedMessage[],
	since: number,
): Promise<{ candidates: GmailMessageBody[]; complete: boolean }> {
	// Gmail lists the newest first; the attempt's own message is among the oldest.
	const wanted = refs.toReversed().slice(0, MAX_CANDIDATES);
	const candidates: GmailMessageBody[] = [];
	let complete = wanted.length === refs.length;
	for (const { providerId, threadId } of wanted) {
		try {
			const { message } = await fetchGmailBody(context, { kind: "email", providerId });
			if (message.threadId !== threadId) throw new PluginError("TRANSIENT");
			if (!isSent(message)) continue;
			if (message.internalDate >= since) candidates.push(message);
			else complete = false;
		} catch (error) {
			if (call.aborted) throw new PluginError("TRANSIENT");
			const stops = error instanceof PluginError && STOPS_SCAN.has(error.result.code);
			// With nothing found yet, the refusal itself tells the host more than an empty scan.
			if (stops && candidates.length === 0) throw error;
			complete = false;
			if (stops || context.signal.aborted) break;
		}
	}
	return { candidates, complete };
}

/**
 * The account's sent messages since the attempt, for the host to match. It never decides whether
 * a send took effect: whatever it can't list, read or date only leaves the scan incomplete.
 */
export async function reconcileGmailSend(
	context: PluginContext,
	args: { readonly attemptAt: number; readonly target: ReconcileTarget },
): Promise<ReconcileResult> {
	const { attemptAt, target } = capture(args);
	// Gmail may date a message in whole seconds.
	const second = Math.floor(attemptAt / 1_000);
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), SCAN_MS);
	timer.unref?.();
	const bounded = Object.freeze({
		...context,
		signal: AbortSignal.any([context.signal, deadline.signal]),
	});
	const scan = async (search: string, threadId?: string) => {
		const listed = await listSent(bounded, search, threadId);
		const read = await readSent(bounded, context.signal, listed.refs, second * 1_000);
		return {
			empty: listed.refs.length === 0,
			candidates: Object.freeze(read.candidates.sort((a, b) => a.internalDate - b.internalDate)),
			complete: listed.complete && read.complete,
		};
	};
	try {
		const byId = `rfc822msgid:${target.rfc822MessageId?.slice(1, -1) ?? ""}`;
		const named = isGmailSentSearch(byId) ? await scan(byId) : undefined;
		if (named !== undefined && named.candidates.length > 0)
			return Object.freeze({ candidates: named.candidates, complete: named.complete });
		// Gmail need not keep a Message-ID, so finding nothing under one proves nothing.
		const sent = await scan(`after:${Math.max(0, second - CLOCK_SKEW_SECONDS)}`, target.threadId);
		return Object.freeze({
			candidates: sent.candidates,
			complete: sent.complete && (named === undefined || named.empty),
		});
	} finally {
		clearTimeout(timer);
	}
}

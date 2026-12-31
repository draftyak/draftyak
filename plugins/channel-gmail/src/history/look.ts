import { isUtf8 } from "node:buffer";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { PluginContext } from "@draftyak/sdk";
import { copyHistoryData } from "./page.ts";
import {
	checkPlace,
	type GmailPlace,
	type GmailWindows,
	MAX_PAGE_BYTES,
	MAX_SECONDS,
	PAGE_MS,
	readWindows,
	startPlace,
} from "./windows.ts";

/**
 * A second look for mail that came just before a listing. Gmail's search may trail behind the
 * mailbox, and such mail is older than the position that the changes go on from.
 */
export interface GmailLook {
	/** When the listing began, in epoch seconds of this computer's clock. */
	readonly begun: number;
	/** The first second to look at. */
	readonly first: number;
	readonly place: GmailPlace;
}

/** How long Gmail's search may trail. */
const TRAIL_SECONDS = 120;
/** A page of a listing may take a minute and more, so the mail it shows can be that much newer. */
const MARGIN_SECONDS = TRAIL_SECONDS + 180;
/** With its lists a page costs no more than a page of changes. */
const MAX_READS = 48;

const clock = (): number => Math.floor(Date.now() / 1_000);

/**
 * The first second of a look, by the newest mail that the listing saw at first. Where this
 * computer's clock is ahead of Gmail's, that mail is closer to the truth.
 */
export function lookFrom(newest: number, now: number): number {
	return Math.max(1, Math.min(newest, now) - MARGIN_SECONDS);
}

export function planLook(first: number, begun: number): GmailLook {
	return { begun, first, place: startPlace(first, begun) };
}

/** Whether Gmail's search shows everything by now that came before the listing. */
export function lookDue({ begun }: GmailLook): boolean {
	return clock() >= begun + TRAIL_SECONDS;
}

/** The look as it is put off. The wait begins anew when the clock was set back. */
export function laterLook(look: GmailLook): GmailLook {
	return { ...look, begun: Math.min(look.begun, clock()) };
}

export function encodeLook({ begun, first, place }: GmailLook): string {
	const { before, done, seconds, top } = place;
	const json = canonicalize([begun, first, top, before, seconds, done]);
	return Buffer.from(json, "utf8").toString("base64url");
}

/** Refuses whatever `encodeLook` wouldn't have written. */
export function decodeLook(encoded: string): GmailLook {
	const bytes = Buffer.from(encoded, "base64url");
	if (!isUtf8(bytes)) throw new Error();
	const data = copyHistoryData(JSON.parse(bytes.toString("utf8")));
	if (!Array.isArray(data) || data.length !== 6) throw new Error();
	const [begun, first, top, before, seconds, done] = data;
	for (const value of [begun, first])
		if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SECONDS) throw new Error();
	const look = { begun, first, place: { top, before, seconds, done } };
	checkPlace(look.place, first);
	if (encodeLook(look) !== encoded) throw new Error();
	return look;
}

/** One page of the look, and what is left of it. It can name mail that is known already. */
export async function lookAgain(
	context: PluginContext,
	look: GmailLook,
): Promise<{ readonly changes: GmailWindows["changes"]; readonly left?: GmailLook }> {
	const { first } = look;
	const { changes, place } = await readWindows(context, look.place, {
		first,
		since: first * 1_000,
		maxReads: MAX_READS,
		maxBytes: MAX_PAGE_BYTES,
		end: performance.now() + PAGE_MS,
	});
	return place.before > first ? { changes, left: { ...look, place } } : { changes };
}

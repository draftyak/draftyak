import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { HostFetchParams } from "@draftyak/protocol/host-channel";
import { createPluginContext, HostError, memoryHost } from "@draftyak/sdk";
import { expect, it } from "vitest";
import { syncGmail } from "../src/sync-data.ts";

const NOW = Date.now();
const DAY = 86_400_000;
const SINCE = NOW - 90 * DAY;
const MESSAGES = 200_000;
/** The hub ends a listing that has more pages than this. */
const HUB_PAGES = 4_096;
const API = "/gmail/v1/users/me/";

/** The dates, the oldest first: half of the mail comes evenly, the rest in 25 bursts. */
function dates(): Float64Array {
	const all = new Float64Array(MESSAGES);
	const half = MESSAGES / 2;
	for (let at = 0; at < half; at++) all[at] = SINCE + Math.floor((at * 90 * DAY) / half);
	for (let at = half; at < MESSAGES; at++) {
		const burst = (at * 7) % 25;
		all[at] = SINCE + burst * 3.5 * DAY + ((at * 104_729) % 1_800_000);
	}
	return all.sort();
}

it("lists 200,000 messages in pages of a known price", async () => {
	const sorted = dates();
	const name = (at: number): string => `${((at * 7_919) % MESSAGES).toString(16)}x${at}`;
	/** The first message that is as new as this. */
	const first = (date: number): number => {
		let low = 0;
		let high = MESSAGES;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((sorted[middle] ?? 0) < date) low = middle + 1;
			else high = middle;
		}
		return low;
	};
	const answer = (url: URL): unknown => {
		const path = url.pathname.slice(API.length);
		if (path === "profile")
			return {
				emailAddress: "owner@draftyak.example",
				messagesTotal: MESSAGES,
				threadsTotal: MESSAGES,
				historyId: "1000",
			};
		if (path === "messages") {
			const query = /^after:(\d+)(?: before:(\d+))?$/.exec(url.searchParams.get("q") ?? "");
			const [, after, before] = query ?? [];
			// Both limits leave out their own second here, and Gmail may include it.
			const low = first((Number(after) + 1) * 1_000);
			const high = before === undefined ? MESSAGES : first(Number(before) * 1_000);
			const from = high - Number(url.searchParams.get("pageToken") ?? 0);
			const size = Math.min(500, from - low);
			return {
				messages: Array.from({ length: size }, (_, at) => {
					const id = name(from - 1 - at);
					return { id, threadId: `t${id}` };
				}),
				...(from - size > low ? { nextPageToken: String(high - from + size) } : {}),
				resultSizeEstimate: high - low,
			};
		}
		const id = decodeURIComponent(path.slice("messages/".length));
		return {
			id,
			threadId: `t${id}`,
			labelIds: ["INBOX"],
			internalDate: String(sorted[Number(id.split("x")[1])]),
			sizeEstimate: 10_000,
		};
	};

	const stored = new Set<string>();
	let cursor: string | undefined;
	let pages = 0;
	let most = 0;
	let reads = 0;
	for (let more = true; more && pages < HUB_PAGES; pages++) {
		let units = 0;
		const host = memoryHost(async (method, params) => {
			if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
			const url = new URL(HostFetchParams.parse(params).url);
			const path = url.pathname.slice(API.length);
			if (path === "profile") units += 1;
			else if (path === "messages") units += 5;
			else {
				units += 20;
				reads++;
			}
			const body = Buffer.from(JSON.stringify(answer(url)));
			return { status: 200, headers: [], body: { base64: body.toString("base64url") } };
		});
		const context = createPluginContext({ plugin: "@example/gmail-scale" }, host);
		const page: SyncPage = await syncGmail(context, {
			mode: "initial",
			since: SINCE,
			...(cursor === undefined ? {} : { cursor }),
		});
		host.close();
		for (const change of page.changes)
			if (change.kind === "email.message") stored.add(change.providerId);
		most = Math.max(most, units);
		cursor = page.cursor;
		more = page.more;
	}
	expect(cursor).toMatch(/^gh1\.l\.[\w-]+\.gh1\.p\.1000$/);
	expect(stored.size).toBe(MESSAGES);
	expect(most).toBeLessThanOrEqual(1_141);
	// Hardly any message is read twice.
	expect(reads).toBeLessThan(MESSAGES * 1.01);
});

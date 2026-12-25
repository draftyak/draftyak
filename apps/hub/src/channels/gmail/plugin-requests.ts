import type { HostErrorCode, HostFetchParams } from "@draftyak/protocol/host-channel";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import {
	type ChannelUrl,
	canonicalChannelUrl,
	classifyChannelRequest,
} from "../../plugins/broker/channel/index.ts";
import { PluginHostRefusal } from "../../plugins/supervisor/index.ts";
import { GMAIL_MAX_CALL_UNITS, GMAIL_READ_UNITS } from "./sync-budget.ts";

export type GmailProfile = "gmail-v1" | "gmail-readonly-v1";

/** The one message whose raw form a call may save, and the only place it may save it to. */
export interface GmailRawMessage {
	readonly providerId: string;
	readonly open: () => JsonMemberWriter;
}

const { profile, history, list, metadata, thread, raw: rawForm } = GMAIL_READ_UNITS;
const HIGHEST_UNITS = Math.max(...Object.values(GMAIL_READ_UNITS));

export function refuseRequest(code: HostErrorCode): never {
	throw new PluginHostRefusal(code);
}

/** Google returns a whole message for a format it isn't told, or is told twice. */
function formatOf({ href }: ChannelUrl): string | undefined {
	const formats = new URL(href).searchParams.getAll("format");
	return formats.length === 1 ? formats[0] : undefined;
}

/** The price of a read by its path and format. One that has no known price costs the highest. */
function unitsOf(url: ChannelUrl): number {
	// A read of the profile starts with /gmail/v1/users/{user}.
	const [, , , , collection, id, part] = url.segments;
	if (part !== undefined) return HIGHEST_UNITS;
	if (id === undefined) {
		if (collection === "profile") return profile;
		if (collection === "history") return history;
		return collection === "messages" ? list : HIGHEST_UNITS;
	}
	const format = formatOf(url);
	const brief = format === "metadata" || format === "minimal";
	if (collection === "messages" && format === "raw") return rawForm;
	if (collection === "messages" && brief) return metadata;
	return collection === "threads" && brief ? thread : HIGHEST_UNITS;
}

/** What one running call asks Google for: how much it has cost, and whether it may be asked. */
export class GmailCallRequests {
	readonly #profile: GmailProfile;
	readonly #raw: GmailRawMessage | undefined;
	#units = 0;
	#asked = false;
	#opened = false;
	#saved = false;
	constructor(profile: GmailProfile, raw?: GmailRawMessage) {
		this.#profile = profile;
		this.#raw = raw;
	}

	get units(): number {
		return this.#units;
	}

	/** Whether Google can have refused anything: it was asked, and its raw message isn't half saved. */
	get refusable(): boolean {
		return this.#units > 0 && this.#opened === this.#saved;
	}

	/** Counts a read before it goes out, or refuses it. These calls never do anything else. */
	admit({ method, url: href, saveAs, sendTicket }: HostFetchParams): undefined {
		const url = canonicalChannelUrl(href);
		const found = url && classifyChannelRequest(this.#profile, method, url);
		if (sendTicket !== undefined || !found || !("class" in found) || found.class !== "read")
			return refuseRequest("DENIED");
		if (saveAs !== undefined && !this.#savesRaw(url, saveAs)) refuseRequest("DENIED");
		const units = unitsOf(url);
		if (this.#units + units > GMAIL_MAX_CALL_UNITS) refuseRequest("TOO_LARGE");
		this.#units += units;
		this.#asked ||= saveAs !== undefined;
	}

	#savesRaw(url: ChannelUrl, saveAs: NonNullable<HostFetchParams["saveAs"]>): boolean {
		const [, , , , collection, id, part] = url.segments;
		return (
			this.#raw !== undefined &&
			!this.#opened &&
			saveAs !== "blob" &&
			saveAs.member === "raw" &&
			collection === "messages" &&
			id === encodeURIComponent(this.#raw.providerId) &&
			part === undefined &&
			formatOf(url) === "raw"
		);
	}

	/** Where the asked message goes as its response arrives. Only one response can go there. */
	openRaw(): JsonMemberWriter {
		const raw = this.#raw;
		if (raw === undefined || !this.#asked || this.#opened) return refuseRequest("DENIED");
		this.#opened = true;
		const writer = raw.open();
		return Object.freeze({
			write: (bytes, signal) => writer.write(bytes, signal),
			commit: async (signal) => {
				const saved = await writer.commit(signal);
				this.#saved = true;
				return saved;
			},
			abort: () => writer.abort(),
		} satisfies JsonMemberWriter);
	}
}

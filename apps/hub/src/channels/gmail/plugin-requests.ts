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
	constructor(profile: GmailProfile, raw?: GmailRawMessage) {
		this.#profile = profile;
		this.#raw = raw;
	}

	get units(): number {
		return this.#units;
	}

	/** Counts a request before it goes out, or refuses it. These calls read, and do nothing else. */
	admit({ method, url: href, saveAs, sendTicket }: HostFetchParams): void {
		if (sendTicket !== undefined) refuseRequest("DENIED");
		const url = canonicalChannelUrl(href);
		const found = url && classifyChannelRequest(this.#profile, method, url);
		const kind = found && "class" in found ? found.class : undefined;
		if (kind === "organize") refuseRequest("DENIED");
		const read = kind === "read" ? url : undefined;
		if (read !== undefined && saveAs !== undefined) {
			if (!this.#savesRaw(read, saveAs)) refuseRequest("DENIED");
			this.#asked = true;
		}
		// The broker gets the others as well: it refuses each of them and keeps a record of it.
		const units = read === undefined ? HIGHEST_UNITS : unitsOf(read);
		if (this.#units + units > GMAIL_MAX_CALL_UNITS) refuseRequest("TOO_LARGE");
		this.#units += units;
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
		if (this.#raw === undefined || !this.#asked || this.#opened) return refuseRequest("DENIED");
		this.#opened = true;
		return this.#raw.open();
	}
}

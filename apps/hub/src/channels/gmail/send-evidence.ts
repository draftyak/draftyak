import { randomBytes } from "node:crypto";
import {
	type ClaimStamp,
	normalizeAddresses,
	normalizeSubject,
	snapshotClaimStamp,
	textSha256,
} from "@draftyak/mime";
import { sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { CurrentSendSnapshotV1, contentHash } from "@draftyak/protocol/snapshot";
import { captureDraftData } from "../../drafts/revisions.ts";
import {
	gmailMessageText,
	type NativeRenderedSend,
	renderNativeBuiltinSend,
} from "../../outbox/renderers/index.ts";

/**
 * What a sent copy of one approved message must match. Addresses, subject and text are kept only
 * as digests of their normalized form.
 */
export interface GmailSendEvidence {
	readonly outboxId: string;
	readonly accountId: string;
	readonly contentHash: string;
	readonly epoch: number;
	readonly messageId: string;
	readonly dateMs: number;
	readonly mimeBoundary: string;
	readonly uploadBoundary: string;
	readonly bodySha256: string;
	readonly threadId: string | null;
	readonly toSha256: string;
	readonly ccSha256: string;
	readonly subjectSha256: string;
	readonly textSha256: string;
}
declare const preparedBrand: unique symbol;
export interface PreparedGmailSend {
	readonly [preparedBrand]: true;
}
export interface GmailSendInput {
	readonly snapshot: CurrentSendSnapshotV1;
	readonly attachments: readonly Uint8Array[];
	readonly nowMs: number;
}
export interface OpenedGmailSend {
	readonly rendered: NativeRenderedSend;
	readonly evidence: GmailSendEvidence;
}
export class GmailSendError extends Error {
	readonly code = "GMAIL_SEND_UNAVAILABLE";
	constructor() {
		super("Gmail send unavailable");
		this.name = "GmailSendError";
	}
}
const refused = (): GmailSendError => new GmailSendError();
const prepared = new WeakMap<PreparedGmailSend, OpenedGmailSend>();

export const gmailAddressesSha256 = (addresses: readonly string[]): string =>
	sha256Hex(canonicalize(normalizeAddresses(addresses)));
export const gmailSubjectSha256 = (subject: string): string => sha256Hex(normalizeSubject(subject));

/** True for a Message-ID that some claim of a hub made up. */
export const isHubMessageId = (value: string): boolean =>
	/^<[0-9a-f]{40}@draftyak\.invalid>$/.test(value);

/** Random identifiers and a whole-second Date for one claim; none comes from the message. */
export function createGmailClaimStamp(nowMs: number): ClaimStamp {
	return snapshotClaimStamp({
		// Short enough that the header is never folded.
		messageId: `<${randomBytes(20).toString("hex")}@draftyak.invalid>`,
		dateMs: Math.floor(nowMs / 1_000) * 1_000,
		mimeBoundary: randomBytes(24).toString("hex"),
		// The prefix is not a hex digit, so the two boundaries can never be equal.
		uploadBoundary: `u_${randomBytes(24).toString("hex")}`,
	});
}

/** Renders the one request a claim may send, with the evidence stored beside it. */
export async function prepareGmailSend(input: GmailSendInput): Promise<PreparedGmailSend> {
	try {
		const snapshot = CurrentSendSnapshotV1.parse(captureDraftData(input.snapshot));
		if (snapshot.kind !== "email") throw refused();
		const stamp = createGmailClaimStamp(input.nowMs),
			rendered = await renderNativeBuiltinSend({
				snapshot,
				profile: "gmail-v1",
				declaration: { render: "gmail-rfc5322" },
				stamp,
				attachments: input.attachments,
			}),
			handle = Object.freeze(Object.create(null)) as PreparedGmailSend;
		prepared.set(
			handle,
			Object.freeze({
				rendered,
				evidence: Object.freeze({
					outboxId: snapshot.outbox,
					accountId: snapshot.account,
					contentHash: contentHash(snapshot),
					epoch: snapshot.epoch,
					...stamp,
					bodySha256: sha256Hex(rendered.body),
					threadId: snapshot.email.threadId ?? null,
					toSha256: gmailAddressesSha256(snapshot.email.to),
					ccSha256: gmailAddressesSha256(snapshot.email.cc),
					subjectSha256: gmailSubjectSha256(snapshot.email.subject),
					textSha256: textSha256(gmailMessageText(snapshot.body)),
				}),
			}),
		);
		return handle;
	} catch {
		throw refused();
	}
}

/** Single use: the claim that takes the request is the only one that may store it. */
export function takePreparedGmailSend(handle: PreparedGmailSend): OpenedGmailSend {
	const opened = prepared.get(handle);
	prepared.delete(handle);
	if (!opened) throw refused();
	return opened;
}

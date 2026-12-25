import { type ClaimStamp, normalizeAddresses, normalizeSubject, textSha256 } from "@draftyak/mime";
import { sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { gmailMessageText } from "../../outbox/renderers/index.ts";

/** What a sent copy of one approved message must match. Its contents are kept only as digests. */
export interface GmailSendEvidence extends ClaimStamp {
	readonly threadId: string | null;
	readonly toSha256: string;
	readonly ccSha256: string;
	readonly subjectSha256: string;
	readonly textSha256: string;
	/** Of the file names and sizes. */
	readonly attachmentsSha256: string;
}
export interface GmailFile {
	readonly filename: string;
	readonly size: number;
}
export class GmailSendError extends Error {
	readonly code = "GMAIL_SEND_UNAVAILABLE";
	constructor() {
		super("Gmail send unavailable");
		this.name = "GmailSendError";
	}
}

export const gmailAddressesSha256 = (addresses: readonly string[]): string =>
	sha256Hex(canonicalize(normalizeAddresses(addresses)));
export const gmailSubjectSha256 = (subject: string): string => sha256Hex(normalizeSubject(subject));
export const gmailFilesSha256 = (files: readonly GmailFile[]): string =>
	sha256Hex(
		canonicalize(files.map(({ filename, size }) => `${size} ${filename.normalize("NFC")}`).sort()),
	);

/** Whether nothing but the Message-ID and the time tells the sent copies of two messages apart. */
export const isSameGmailMail = (one: GmailSendEvidence, other: GmailSendEvidence): boolean =>
	(
		[
			"threadId",
			"toSha256",
			"ccSha256",
			"subjectSha256",
			"textSha256",
			"attachmentsSha256",
		] as const
	).every((key) => one[key] === other[key]);

/** True for a Message-ID that some claim of a hub made up. */
export const isHubMessageId = (value: string): boolean =>
	/^<[0-9a-f]{40}@draftyak\.invalid>$/.test(value);

export function gmailSendEvidence(
	{ email, body, attachments }: Extract<CurrentSendSnapshotV1, { readonly kind: "email" }>,
	stamp: ClaimStamp,
): GmailSendEvidence {
	return Object.freeze({
		...stamp,
		threadId: email.threadId ?? null,
		toSha256: gmailAddressesSha256(email.to),
		ccSha256: gmailAddressesSha256(email.cc),
		subjectSha256: gmailSubjectSha256(email.subject),
		textSha256: textSha256(gmailMessageText(body)),
		attachmentsSha256: gmailFilesSha256(attachments),
	});
}

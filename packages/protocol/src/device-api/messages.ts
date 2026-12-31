import * as z from "zod";
import { Sha256Hex, Ulid } from "../scalars.ts";
import { isExactAddress } from "./addresses.ts";
import { isPart, PART_BYTES, PartData } from "./parts.ts";

/** The most links of one message that the hub gives a number. */
export const MESSAGE_LINKS_MAX = 512;
/** The most characters of a link's address. */
export const LINK_ADDRESS_MAX = 4_096;

// The URL standard's form of an http or https address. After the host only visible ASCII stands,
// without the signs that no address may hold; the hub writes those as escapes. The standard itself
// escapes an apostrophe in a query.
const LINK_ADDRESS =
	/^(https?):\/\/([a-z0-9._-]+|\[[0-9a-f:]+\])(?::([1-9][0-9]{0,4}))?(\/(?:[!$-;=@-Z_a-z~]|\[|\])*)(?:\?(?:[!$-&(-;=?-Z_a-z~]|\[|\])*)?(?:#(?:[!#-;=?-Z_a-z~]|\[|\])*)?$/;
// A path segment that a URL parser resolves: `.` or `..`, each dot also as `%2e`.
const DOTS = /^(?:\.|%2e){1,2}$/i;
// An IPv6 address, or a name that a URL parser reads as an IPv4 one: its last label is a number.
const IP_HOST = /^\[|(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)\.?$/;
const isLabel = (label: string): boolean => label.length >= 1 && label.length <= 63;
function isLinkAddress(text: string): boolean {
	const [, scheme, host = "", port, path = ""] = LINK_ADDRESS.exec(text) ?? [];
	const name = host.endsWith(".") ? host.slice(0, -1) : host;
	return (
		scheme !== undefined &&
		port !== (scheme === "https" ? "443" : "80") &&
		Number(port ?? 1) <= 65_535 &&
		(IP_HOST.test(host)
			? isExactAddress(`${host}:1`)
			: name.length <= 253 && name.split(".").every(isLabel)) &&
		!path.split("/").some((segment) => DOTS.test(segment))
	);
}
const LinkNumber = z.int().min(1).max(MESSAGE_LINKS_MAX).meta({
	description: "The number that the hub gave this address among the message's links.",
});

export interface MessageLinkRequest {
	readonly messageId: string;
	readonly link: number;
}
export const MessageLinkRequest: z.ZodType<MessageLinkRequest> = z
	.strictObject({ messageId: Ulid, link: LinkNumber })
	.meta({ id: "draftyak.device-api.MessageLinkRequest" });
export interface MessageLink {
	readonly messageId: string;
	readonly link: number;
	/** Where the link leads. It can hold a secret, so it belongs in no log and on no page. */
	readonly address: string;
}
export const MessageLink: z.ZodType<MessageLink> = z
	.strictObject({
		messageId: Ulid,
		link: LinkNumber,
		address: z
			.string()
			.max(LINK_ADDRESS_MAX)
			.regex(LINK_ADDRESS)
			.refine(isLinkAddress, { message: "an http or https address as the URL standard writes it" })
			.meta({
				description:
					"An http or https address as the URL standard writes it. JSON Schema can't state " +
					"every rule for its host, port and path.",
			}),
	})
	.meta({ id: "draftyak.device-api.MessageLink" });

/** Whether `answer` gives the address of exactly the link that `request` asked for. */
export function checkMessageLink(answer: unknown, request: unknown): boolean {
	try {
		const found = MessageLink.safeParse(answer),
			asked = MessageLinkRequest.safeParse(request);
		return (
			found.success &&
			asked.success &&
			found.data.messageId === asked.data.messageId &&
			found.data.link === asked.data.link
		);
	} catch {
		return false;
	}
}

/** Every part of an attachment but its last holds exactly this many bytes, as in a backup. */
export const ATTACHMENT_PART_BYTES: typeof PART_BYTES = PART_BYTES;
/** The most bytes of an attachment: 35 MiB, as many as the largest message that the hub reads. */
export const ATTACHMENT_MAX_BYTES = 36_700_160;

const attachmentPart = {
	messageId: Ulid,
	sha256: Sha256Hex.meta({
		description: "The attachment, by the SHA-256 that the hub lists for it with the message.",
	}),
	offset: z
		.int()
		.min(0)
		.max(ATTACHMENT_MAX_BYTES - PART_BYTES)
		.multipleOf(PART_BYTES)
		.meta({ description: "Where the part starts." }),
};
export interface AttachmentPartRequest {
	readonly messageId: string;
	readonly sha256: string;
	readonly offset: number;
}
export const AttachmentPartRequest: z.ZodType<AttachmentPartRequest> = z
	.strictObject(attachmentPart)
	.meta({ id: "draftyak.device-api.AttachmentPartRequest" });
export interface AttachmentPart {
	readonly messageId: string;
	readonly sha256: string;
	readonly offset: number;
	/** The attachment's bytes from `offset` as base64url. */
	readonly data: string;
}
export const AttachmentPart: z.ZodType<AttachmentPart> = z
	.strictObject({ ...attachmentPart, data: PartData })
	.meta({ id: "draftyak.device-api.AttachmentPart" });

/** Whether `part` is exactly what `request` asked of an attachment with `size` bytes. */
export function checkAttachmentPart(part: unknown, request: unknown, size: number): boolean {
	try {
		const answer = AttachmentPart.safeParse(part),
			asked = AttachmentPartRequest.safeParse(request);
		if (!answer.success || !asked.success || !Number.isSafeInteger(size)) return false;
		const { messageId, sha256, offset } = asked.data;
		return (
			answer.data.messageId === messageId &&
			answer.data.sha256 === sha256 &&
			answer.data.offset === offset &&
			size <= ATTACHMENT_MAX_BYTES &&
			// Nothing is asked at the end. Only an empty attachment has a part without bytes.
			(offset < size || size === 0) &&
			isPart(answer.data.data, offset, size)
		);
	} catch {
		return false;
	}
}

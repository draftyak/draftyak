import { ApiClientError, type ApiClientErrorCode } from "@draftyak/client";
import { CALENDAR_DATE_PATTERN } from "@draftyak/protocol/date-pattern";
import type { SendReview } from "@draftyak/protocol/device-api";
import {
	bodyText,
	ChatChannelType,
	EmailAddress,
	MediaType,
	oneLine,
	ProviderId,
} from "@draftyak/protocol/entities/common";
import { DraftAuthor } from "@draftyak/protocol/entities/draft";
import { OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import { type Flag, Flags } from "@draftyak/protocol/flags-schema";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Sha256Hex, Ulid, UtcMs } from "@draftyak/protocol/scalars";
import { IanaZone } from "@draftyak/protocol/tool-v1/kinds";
import * as z from "zod";
import type { SpaPlatform } from "../platform/spa-platform.ts";

/** The answer limits of the two device routes. */
export const REVIEW_BYTES = 1_048_576;
export const SCHEDULING_BYTES = 4096;

export interface ReviewReaders {
	readonly readReview: (outboxId: string, signal: AbortSignal) => Promise<SendReview>;
	readonly readScheduling: (signal: AbortSignal) => Promise<SchedulingStatus>;
}

export interface ReviewReadersOptions {
	readonly platform: Pick<SpaPlatform, "fetch">;
	readonly baseUrl: URL;
}

// The hub's own schemas for these answers need Node, so these are browser copies. A test compares
// them.
export const SchedulingReply: z.ZodType<SchedulingStatus> = z.strictObject({
	mode: z.enum(["sidecar", "service"]),
	scheduler: z.enum(["running", "unavailable"]),
	syncPaused: z.boolean(),
});

const WALL_TIME = new RegExp(
	`^(?:${CALENDAR_DATE_PATTERN})T(?:[01][0-9]|2[0-3]):[0-5][0-9][+-](?:[01][0-9]|2[0-3]):[0-5][0-9]$`,
);
const count = z.int().min(0);
const schedule = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("now") }),
	z.strictObject({
		kind: z.literal("at"),
		notBefore: UtcMs,
		zone: IanaZone,
		localWallTime: z
			.string()
			.length(22)
			.regex(WALL_TIME)
			.refine((value) => !value.endsWith("-00:00")),
		latenessSec: z.union([z.literal(900), z.literal(3600), z.literal(14400), z.literal(86400)]),
		holdIfNewInbound: z.boolean(),
	}),
]);
const fields = {
	v: z.literal(1),
	hub: Sha256Hex,
	epoch: count,
	outbox: Ulid,
	account: Ulid,
	conversation: Ulid.nullable(),
	render: z
		.strictObject({
			method: z.enum(["POST", "PUT", "PATCH"]),
			// Never shown, so its exact form is left to the hub. The hash covers it.
			url: z.string(),
			headersSha256: Sha256Hex,
			bodySha256: Sha256Hex,
		})
		.optional(),
	body: z.strictObject({ text: bodyText(100_000), footer: bodyText(10_000) }),
	attachments: z
		.array(
			z.strictObject({
				filename: oneLine(256).min(1),
				contentType: MediaType,
				size: count,
				sha256: Sha256Hex,
			}),
		)
		.max(100),
	schedule,
	source: z.strictObject({
		draft: Ulid,
		rev: z.int().min(1),
		authors: z.array(DraftAuthor).min(1).max(100),
	}),
};
const addresses = z.array(EmailAddress).max(100);
const email = z
	.strictObject({
		from: EmailAddress,
		to: addresses,
		cc: addresses,
		bcc: addresses,
		subject: oneLine(2000),
		threadId: ProviderId.optional(),
		inReplyTo: ProviderId.optional(),
		references: z.array(ProviderId).max(100),
	})
	.refine(({ to, cc, bcc }) => to.length + cc.length + bcc.length > 0);
const chat = z
	.strictObject({
		channelId: ProviderId,
		channelName: oneLine(256),
		channelType: ChatChannelType,
		external: z.boolean(),
		shared: z.boolean().optional(),
		memberCount: count,
		threadTs: ProviderId.optional(),
		broadcast: z.boolean(),
	})
	.refine(({ threadTs, broadcast }) => threadTs !== undefined || !broadcast);
export const SendReviewReply = z.strictObject({
	id: Ulid,
	snapshot: z.discriminatedUnion("kind", [
		z.strictObject({ ...fields, kind: z.literal("email"), email }),
		z.strictObject({ ...fields, kind: z.literal("chat"), conversation: Ulid, chat }),
	]),
	contentHash: Sha256Hex,
	flags: Flags,
	flagsHash: Sha256Hex,
	state: OutboxState,
	stateReason: StateReason.nullable(),
	requiredUsers: z
		.array(Ulid)
		.min(1)
		.refine((users) => new Set(users).size === users.length),
	expiresAt: UtcMs,
}) as z.ZodType<SendReview>;

const REFUSALS: ReadonlyMap<number, ApiClientErrorCode> = new Map([
	[400, "INVALID_REQUEST"],
	[403, "FORBIDDEN"],
	[404, "NOT_FOUND"],
	[503, "UNAVAILABLE"],
]);
const encoder = new TextEncoder();

function refuse(code: ApiClientErrorCode): never {
	throw new ApiClientError(code);
}

async function readBytes(
	response: Response,
	limit: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (reader === undefined) return refuse("CLIENT_INVALID_RESPONSE");
	const bytes = new Uint8Array(limit);
	let length = 0;
	// A platform's own body can ignore the signal, and then a stalled read would never end.
	const stop = (): void => void reader.cancel().catch(() => {});
	signal.addEventListener("abort", stop, { once: true });
	if (signal.aborted) stop();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return bytes.subarray(0, length);
			if (value.byteLength > limit - length) return refuse("CLIENT_INVALID_RESPONSE");
			bytes.set(value, length);
			length += value.byteLength;
		}
	} finally {
		signal.removeEventListener("abort", stop);
		await reader.cancel().catch(() => {});
	}
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function compare(left: string, right: string): number {
	return left < right ? -1 : Number(left > right);
}

/** The flags' hash covers them by code, then detail, whatever order they arrive in. */
function hashedFlags(flags: readonly Flag[]): string {
	return canonicalize(
		[...flags].sort(
			(left, right) =>
				compare(left.code, right.code) || compare(left.detail ?? "", right.detail ?? ""),
		),
	);
}

/** Two reads of the device API through the page's platform. There is no way to approve here. */
export function createReviewReaders({ platform, baseUrl }: ReviewReadersOptions): ReviewReaders {
	const base = new URL(baseUrl);

	async function read<Value>(
		path: string,
		limit: number,
		check: (value: unknown) => Value | Promise<Value>,
		signal: AbortSignal,
	): Promise<Value> {
		if (signal.aborted) return refuse("CLIENT_ABORTED");
		let bytes: Uint8Array;
		try {
			const response = await platform.fetch(
				new Request(new URL(path, base), { headers: { accept: "application/json" }, signal }),
			);
			if (response.status !== 200) {
				await response.body?.cancel().catch(() => {});
				return refuse(REFUSALS.get(response.status) ?? "CLIENT_INVALID_RESPONSE");
			}
			if (!/^application\/json\s*(?:;|$)/i.test(response.headers.get("content-type") ?? ""))
				return refuse("CLIENT_INVALID_RESPONSE");
			bytes = await readBytes(response, limit, signal);
			if (signal.aborted) return refuse("CLIENT_ABORTED");
		} catch (error) {
			if (signal.aborted) return refuse("CLIENT_ABORTED");
			return refuse(error instanceof ApiClientError ? error.code : "CLIENT_UNAVAILABLE");
		}
		let value: Value;
		try {
			value = await check(parseStrict(bytes));
		} catch {
			return refuse("CLIENT_INVALID_RESPONSE");
		}
		return signal.aborted ? refuse("CLIENT_ABORTED") : value;
	}

	async function checkReview(value: unknown): Promise<SendReview> {
		const review = SendReviewReply.parse(value);
		const [content, flags] = await Promise.all([
			sha256Hex(canonicalize(review.snapshot)),
			sha256Hex(hashedFlags(review.flags)),
		]);
		if (content !== review.contentHash || flags !== review.flagsHash)
			return refuse("CLIENT_INVALID_RESPONSE");
		return review;
	}

	return Object.freeze({
		async readReview(outboxId: string, signal: AbortSignal): Promise<SendReview> {
			if (!Ulid.safeParse(outboxId).success) return refuse("CLIENT_INVALID_REQUEST");
			const path = `/device/v1/outbox/${outboxId}/snapshot`;
			const review = await read(path, REVIEW_BYTES, checkReview, signal);
			return review.id === outboxId ? review : refuse("CLIENT_INVALID_RESPONSE");
		},
		readScheduling: (signal: AbortSignal): Promise<SchedulingStatus> =>
			read(
				"/device/v1/scheduling",
				SCHEDULING_BYTES,
				(value) => SchedulingReply.parse(value),
				signal,
			),
	});
}

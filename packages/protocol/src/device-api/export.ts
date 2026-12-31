import * as z from "zod";
import { Sha256Hex, Ulid } from "../scalars.ts";
import { isPart, PART_BYTES, PartData } from "./parts.ts";

/** Every part of an export's file but its last holds exactly this many bytes, as in a backup. */
export const EXPORT_PART_BYTES: typeof PART_BYTES = PART_BYTES;
/** The most bytes in each file: 1 GiB before encryption, and 1 MiB for what encryption adds. */
export const EXPORT_FILE_MAX_BYTES = 1_074_790_400;

/**
 * Of a mail account, `mbox` holds the stored messages and `metadata` describes every message. Of a
 * chat account, `messages` holds every stored message.
 */
export type ExportFileKind = "mbox" | "metadata" | "messages";
interface ExportBinding {
	/** The accepted `data.export` operation. */
	readonly id: string;
	/** The device that signed it, the only one that gets the files. */
	readonly device: string;
}
/** What the hub has read so far, and in `ready` what the files hold. */
interface ExportCounts {
	/** The messages in `metadata`, or those in `messages`. */
	readonly messages: number;
	/** Those of them whose stored body is in `mbox`. In `messages` every message has its body. */
	readonly bodies: number;
}
export interface ExportFile<Kind extends ExportFileKind = ExportFileKind> {
	readonly file: Kind;
	readonly byteLength: number;
	readonly sha256: string;
}
/** Of a mail account, or of a chat account, in the order their parts are fetched. */
type ExportFiles =
	| readonly [ExportFile<"mbox">, ExportFile<"metadata">]
	| readonly [ExportFile<"messages">];
export type ExportStatus =
	| (ExportBinding & ExportCounts & { readonly state: "preparing" })
	| (ExportBinding &
			ExportCounts & {
				readonly state: "ready";
				readonly files: ExportFiles;
				readonly remainingMs: number;
			})
	| (ExportBinding & {
			readonly state: "failed";
			readonly reason: "recipient" | "limit" | "cancelled" | "unavailable";
	  });
const count = (description: string) => z.int().min(0).meta({ description });
const countsAgree = ({ messages, bodies }: ExportCounts): boolean => bodies <= messages;
const contents = { byteLength: z.int().min(1).max(EXPORT_FILE_MAX_BYTES), sha256: Sha256Hex };
export const ExportStatus: z.ZodType<ExportStatus> = z
	.discriminatedUnion("state", [
		z
			.strictObject({
				state: z.literal("preparing"),
				id: Ulid,
				device: Ulid,
				messages: count("Messages the hub has read so far."),
				bodies: count("Those of them that it has the body of."),
			})
			.refine(countsAgree, { message: "more bodies than messages" }),
		z
			.strictObject({
				state: z.literal("ready"),
				id: Ulid,
				device: Ulid,
				messages: count("Messages in the metadata file or in the messages file."),
				bodies: count("Those of them in the mbox file, or all in the messages file."),
				files: z.union([
					z.tuple([
						z.strictObject({ file: z.literal("mbox"), ...contents }),
						z.strictObject({ file: z.literal("metadata"), ...contents }),
					]),
					z.tuple([z.strictObject({ file: z.literal("messages"), ...contents })]),
				]),
				remainingMs: z.int().min(1).max(3_600_000).meta({
					description: "How long the hub still keeps the files if no other part is fetched.",
				}),
			})
			.refine(countsAgree, { message: "more bodies than messages" })
			.refine(
				({ messages, bodies, files }) => files[0].file !== "messages" || bodies === messages,
				{ message: "a message of a chat account without its body" },
			),
		z.strictObject({
			state: z.literal("failed"),
			id: Ulid,
			device: Ulid,
			reason: z.enum(["recipient", "limit", "cancelled", "unavailable"]),
		}),
	])
	.meta({ id: "draftyak.device-api.ExportStatus" });

const fileKind = z.enum(["mbox", "metadata", "messages"]);
export interface ExportPartRequest {
	readonly id: string;
	readonly file: ExportFileKind;
	readonly offset: number;
}
export const ExportPartRequest: z.ZodType<ExportPartRequest> = z
	.strictObject({ id: Ulid, file: fileKind, offset: z.int().min(0) })
	.meta({ id: "draftyak.device-api.ExportPartRequest" });
/** A backup's part and the file it belongs to: at one offset, parts of two files look alike. */
export interface ExportPart {
	readonly id: string;
	readonly file: ExportFileKind;
	readonly offset: number;
	/** The bytes from `offset` as base64url; none at the end of the last file. */
	readonly data: string;
}
export const ExportPart: z.ZodType<ExportPart> = z
	.strictObject({ id: Ulid, file: fileKind, offset: z.int().min(0), data: PartData })
	.meta({ id: "draftyak.device-api.ExportPart" });
export interface ExportCancelRequest {
	readonly id: string;
}
export const ExportCancelRequest: z.ZodType<ExportCancelRequest> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.ExportCancelRequest" });
export interface ExportCancelled {
	readonly id: string;
}
export const ExportCancelled: z.ZodType<ExportCancelled> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.ExportCancelled" });

interface ExportContext {
	readonly operation: string;
	readonly device: string;
	readonly channel: "email" | "chat";
}
const ExportContext: z.ZodType<ExportContext> = z.strictObject({
	operation: Ulid,
	device: Ulid,
	channel: z.enum(["email", "chat"]),
});
function isOfChannel(status: ExportStatus, channel: ExportContext["channel"]): boolean {
	if (status.state === "failed") return true;
	if (channel === "chat" && status.bodies !== status.messages) return false;
	return (
		status.state === "preparing" || (status.files[0].file === "messages") === (channel === "chat")
	);
}
/**
 * Whether `status` is the export of this operation, made for this device, and of an account of the
 * channel that the operation's record names.
 */
export function checkExportStatus(status: unknown, context: ExportContext): boolean {
	try {
		const answer = ExportStatus.safeParse(status),
			expected = ExportContext.safeParse(context);
		return (
			answer.success &&
			expected.success &&
			answer.data.id === expected.data.operation &&
			answer.data.device === expected.data.device &&
			isOfChannel(answer.data, expected.data.channel)
		);
	} catch {
		return false;
	}
}
/** Whether `part` is exactly what `request` asked of the ready export `status`, which was checked before. */
export function checkExportPart(part: unknown, request: unknown, status: unknown): boolean {
	try {
		const answer = ExportPart.safeParse(part),
			asked = ExportPartRequest.safeParse(request),
			whole = ExportStatus.safeParse(status);
		if (!answer.success || !asked.success || !whole.success || whole.data.state !== "ready")
			return false;
		const { id, file, offset } = asked.data,
			files: readonly ExportFile[] = whole.data.files,
			byteLength = files.find((each) => each.file === file)?.byteLength;
		return (
			byteLength !== undefined &&
			whole.data.id === id &&
			answer.data.id === id &&
			answer.data.file === file &&
			answer.data.offset === offset &&
			// Only the last file is asked for at its end: the first part of `metadata` follows `mbox`.
			(offset < byteLength || file !== "mbox") &&
			isPart(answer.data.data, offset, byteLength)
		);
	} catch {
		return false;
	}
}

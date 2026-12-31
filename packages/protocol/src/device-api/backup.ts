import * as z from "zod";
import { Sha256Hex, Ulid } from "../scalars.ts";
import { isPart, PART_BYTES, PartData } from "./parts.ts";

/** Every part of a backup file but its last holds exactly this many bytes. */
export const BACKUP_PART_BYTES: typeof PART_BYTES = PART_BYTES;

interface BackupBinding {
	/** The accepted `data.backup` operation. */
	readonly id: string;
	/** The device that signed it, the only one that gets the file. */
	readonly device: string;
}
export type BackupFile =
	| (BackupBinding & { readonly state: "preparing" })
	| (BackupBinding & {
			readonly state: "ready";
			readonly byteLength: number;
			readonly sha256: string;
			readonly remainingMs: number;
	  });
export const BackupFile: z.ZodType<BackupFile> = z
	.discriminatedUnion("state", [
		z.strictObject({ state: z.literal("preparing"), id: Ulid, device: Ulid }),
		z.strictObject({
			state: z.literal("ready"),
			id: Ulid,
			device: Ulid,
			byteLength: z.int().min(1),
			sha256: Sha256Hex,
			remainingMs: z.int().min(1).max(3_600_000).meta({
				description: "How long the hub still keeps the file if no other part is fetched.",
			}),
		}),
	])
	.meta({ id: "draftyak.device-api.BackupFile" });
export interface BackupPartRequest {
	readonly id: string;
	readonly offset: number;
}
export const BackupPartRequest: z.ZodType<BackupPartRequest> = z
	.strictObject({ id: Ulid, offset: z.int().min(0) })
	.meta({ id: "draftyak.device-api.BackupPartRequest" });
export interface BackupPart {
	readonly id: string;
	readonly offset: number;
	/** The bytes from `offset` as base64url; none at the end of the file. */
	readonly data: string;
}
export const BackupPart: z.ZodType<BackupPart> = z
	.strictObject({ id: Ulid, offset: z.int().min(0), data: PartData })
	.meta({ id: "draftyak.device-api.BackupPart" });
export interface BackupCancelRequest {
	readonly id: string;
}
export const BackupCancelRequest: z.ZodType<BackupCancelRequest> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.BackupCancelRequest" });
export interface BackupCancelled {
	readonly id: string;
}
export const BackupCancelled: z.ZodType<BackupCancelled> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.BackupCancelled" });

const BackupContext = z.strictObject({ operation: Ulid, device: Ulid });
/** Whether `file` is the one of this operation, made for this device. */
export function checkBackupFile(
	file: unknown,
	context: { readonly operation: string; readonly device: string },
): boolean {
	try {
		const answer = BackupFile.safeParse(file),
			expected = BackupContext.safeParse(context);
		return (
			answer.success &&
			expected.success &&
			answer.data.id === expected.data.operation &&
			answer.data.device === expected.data.device
		);
	} catch {
		return false;
	}
}
/** Whether `part` is exactly what `request` asked of the ready `file`, which was checked before. */
export function checkBackupPart(part: unknown, request: unknown, file: unknown): boolean {
	try {
		const answer = BackupPart.safeParse(part),
			asked = BackupPartRequest.safeParse(request),
			whole = BackupFile.safeParse(file);
		if (!answer.success || !asked.success || !whole.success || whole.data.state !== "ready")
			return false;
		const { id, offset } = asked.data;
		return (
			whole.data.id === id &&
			answer.data.id === id &&
			answer.data.offset === offset &&
			isPart(answer.data.data, offset, whole.data.byteLength)
		);
	} catch {
		return false;
	}
}

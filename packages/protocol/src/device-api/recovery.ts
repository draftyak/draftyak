import * as z from "zod";
import { Ulid, UtcMs } from "../scalars.ts";

export interface RecoveryInProgress {
	readonly id: string;
	readonly state: "waiting" | "ready";
	readonly startedAt: number;
	readonly remainingMs: number;
	readonly lapsesAt: number;
}
export interface RecoveryStatus {
	/** Null when no recovery is in progress. */
	readonly recovery: RecoveryInProgress | null;
}
export const RecoveryStatus: z.ZodType<RecoveryStatus> = z
	.strictObject({
		recovery: z
			.strictObject({
				id: Ulid,
				state: z.enum(["waiting", "ready"]),
				startedAt: UtcMs,
				remainingMs: z.int().min(0).max(86_400_000).meta({
					description: "Hub running time still to pass before the recovery can be completed.",
				}),
				lapsesAt: UtcMs,
			})
			.refine(
				(value) =>
					(value.state === "ready") === (value.remainingMs === 0) &&
					value.lapsesAt > value.startedAt,
				{ message: "ready exactly when no wait is left, and lapsing after the start" },
			)
			.nullable(),
	})
	.meta({ id: "draftyak.device-api.RecoveryStatus" });
/** Names no recovery, so a device with an old view still stops the one in progress. */
export type RecoveryCancelRequest = Record<string, never>;
export const RecoveryCancelRequest: z.ZodType<RecoveryCancelRequest> = z
	.strictObject({})
	.meta({ id: "draftyak.device-api.RecoveryCancelRequest" });
export interface RecoveryCancelled {
	/** False when no recovery was in progress. */
	readonly cancelled: boolean;
}
export const RecoveryCancelled: z.ZodType<RecoveryCancelled> = z
	.strictObject({ cancelled: z.boolean() })
	.meta({ id: "draftyak.device-api.RecoveryCancelled" });

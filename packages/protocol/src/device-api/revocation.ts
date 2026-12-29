import * as z from "zod";
import { Ulid } from "../scalars.ts";
import { Pin } from "./common.ts";

export interface DeviceRevocationRequest {
	/** The device to revoke, which may be the one that asks. */
	readonly device: string;
	readonly pin: string;
}
export const DeviceRevocationRequest: z.ZodType<DeviceRevocationRequest> = z
	.strictObject({ device: Ulid, pin: Pin })
	.meta({ id: "draftyak.device-api.DeviceRevocationRequest" });
export interface DeviceRevocation {
	/** False when the device had been revoked before. */
	readonly revoked: boolean;
	readonly reapproval: number;
}
export const DeviceRevocation: z.ZodType<DeviceRevocation> = z
	.strictObject({
		revoked: z.boolean(),
		reapproval: z.int().min(0).meta({
			description: "Approved, scheduled or retrying messages that need approval again.",
		}),
	})
	.refine((value) => value.revoked || value.reapproval === 0, {
		message: "only a new revocation returns messages for approval",
	})
	.meta({ id: "draftyak.device-api.DeviceRevocation" });

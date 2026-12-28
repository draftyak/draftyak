import { isIP } from "node:net";
import * as z from "zod";
import { wholeString } from "../entities/common.ts";
import { Ulid } from "../scalars.ts";

// One text for each address, so that two entries can't name the same listener. The reserved ::/8 is
// out except ::1: it holds "::" and the mapped, compatible and NAT64 forms of an IPv4 address.
function isUnicastAddress(text: string): boolean {
	const family = isIP(text);
	if (family === 4) {
		const first = Number.parseInt(text, 10);
		return first > 0 && first < 224;
	}
	if (family !== 6 || !URL.canParse(`http://[${text}]/`)) return false;
	const first = Number.parseInt(text, 16);
	return (
		new URL(`http://[${text}]/`).hostname === `[${text}]` &&
		(text === "::1" || (first >= 0x100 && first < 0xff00))
	);
}
export interface DeviceListener {
	readonly id: string;
	readonly address: string;
	readonly port: number;
	/** `listening`, or why the hub can't listen there. */
	readonly state: "listening" | "denied" | "address-missing" | "in-use" | "failed";
	/** Whether a device connected since the hub began to listen; a firewall can prevent it. */
	readonly reached: boolean;
}
export interface ListenerStatus {
	readonly listeners: readonly DeviceListener[];
}
const listener: z.ZodType<DeviceListener> = z.strictObject({
	id: Ulid,
	address: wholeString(
		z
			.string()
			.min(3)
			.max(39)
			.regex(/^[0-9a-f.:]+$/),
	).refine(isUnicastAddress, { message: "one unicast IP address in canonical text required" }),
	port: z.int().min(1024).max(65_535),
	state: z.enum(["listening", "denied", "address-missing", "in-use", "failed"]),
	reached: z.boolean(),
});
export const ListenerStatus: z.ZodType<ListenerStatus> = z
	.strictObject({
		listeners: z
			.array(listener)
			.max(8)
			.refine(
				(list) =>
					new Set(list.map(({ id }) => id)).size === list.length &&
					new Set(list.map(({ address, port }) => `${address} ${port}`)).size === list.length,
				{ message: "a listener repeats" },
			),
	})
	.meta({ id: "draftyak.device-api.ListenerStatus" });
export interface ListenerRemovalRequest {
	readonly id: string;
}
export const ListenerRemovalRequest: z.ZodType<ListenerRemovalRequest> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.ListenerRemovalRequest" });
export interface ListenerRemoved {
	readonly id: string;
}
export const ListenerRemoved: z.ZodType<ListenerRemoved> = z
	.strictObject({ id: Ulid })
	.meta({ id: "draftyak.device-api.ListenerRemoved" });

import * as z from "zod";
import { sha256Hex } from "../hash.ts";
import { isCanonical } from "../jcs.ts";
import { fromBase64Url, Sha256Hex } from "../scalars.ts";
import {
	type HubKeyRotateStatement,
	openTypedStatement,
	parseStatement,
	SigningKey,
} from "../statements.ts";
import { SignatureText } from "./common.ts";

/** The most often a hub ever changes its identity key, and so the longest chain of records. */
export const HUB_KEY_ROTATIONS_MAX = 4_096;
/** The records of one answer, which so fits in 4 KiB. */
export const HUB_KEY_ROTATIONS_PER_ANSWER = 4;

// A hub's ID is the SHA-256 of its identity key's SPKI DER, which devices pin.
const hubOf = (key: string): string => sha256Hex(fromBase64Url(key) as Uint8Array);

export interface AdminKeyRotateSubject {
	readonly keyUse: "identity";
	/** The hub's present ID. */
	readonly hub: string;
	/** Its ID once the change is made. */
	readonly newHub: string;
	readonly epoch: number;
	readonly devices: number;
}
export const AdminKeyRotateSubject: z.ZodType<AdminKeyRotateSubject> = z
	.strictObject({
		keyUse: z.literal("identity"),
		hub: Sha256Hex,
		newHub: Sha256Hex,
		epoch: z.int().min(0),
		devices: z.int().min(1),
	})
	.refine(({ hub, newHub }) => hub !== newHub, { message: "a new key" })
	.meta({
		id: "draftyak.device-api.AdminKeyRotateSubject",
		description:
			"A security.key-rotate operation: the hub's present and new ID, each the SHA-256 of an " +
			"identity key as devices pin it, the hub's epoch, and how many confirmed devices will " +
			"have to follow, the signing one included. The two IDs differ, which JSON Schema can't " +
			"state.",
	});

export interface HubKeyRotationsRequest {
	/** The hub ID the device has pinned, or the one the records before led to. */
	readonly hub: string;
}
export const HubKeyRotationsRequest: z.ZodType<HubKeyRotationsRequest> = z
	.strictObject({ hub: Sha256Hex })
	.meta({ id: "draftyak.device-api.HubKeyRotationsRequest" });

function rotationOf(text: string): HubKeyRotateStatement | undefined {
	const bytes = fromBase64Url(text);
	return bytes && isCanonical(bytes) ? parseStatement("hub-key-rotate.v1", bytes) : undefined;
}
/** One change of the hub's identity key, signed by the key it ends. */
export interface HubKeyRotation {
	readonly oldKey: string;
	/** The bytes of the signed `hub-key-rotate.v1` statement as base64url. */
	readonly statement: string;
	readonly signature: string;
}
const HubKeyRotation: z.ZodType<HubKeyRotation> = z.strictObject({
	oldKey: SigningKey,
	statement: z
		.string()
		.min(1)
		.max(512)
		.refine((text) => rotationOf(text) !== undefined, {
			message: "canonical hub-key-rotate.v1 statement required",
		}),
	signature: SignatureText,
});
export interface HubKeyRotations {
	/** The changes after the hub ID that was asked about, in the order they were made. */
	readonly rotations: readonly HubKeyRotation[];
	/** Whether others follow the last of them. */
	readonly more: boolean;
}
export const HubKeyRotations: z.ZodType<HubKeyRotations> = z
	.strictObject({
		rotations: z.array(HubKeyRotation).max(HUB_KEY_ROTATIONS_PER_ANSWER),
		more: z.boolean(),
	})
	.refine(({ rotations, more }) => !more || rotations.length === HUB_KEY_ROTATIONS_PER_ANSWER, {
		message: "a full answer before more",
	})
	.meta({ id: "draftyak.device-api.HubKeyRotations" });

const HubKeyChain = z.array(HubKeyRotation).min(1).max(HUB_KEY_ROTATIONS_MAX);
const HubKeyContext = z.strictObject({
	hub: Sha256Hex,
	epoch: z.int().min(0),
	server: Sha256Hex,
});
/**
 * Whether `rotations`, all answers together, lead from the hub ID a device has pinned (`hub`) to
 * the key that the server proved in this handshake (`server`), each made in the epoch the device
 * was paired in. Only then may the device pin the server's key.
 */
export function checkHubKeyChain(
	rotations: unknown,
	context: { readonly hub: string; readonly epoch: number; readonly server: string },
): boolean {
	try {
		const chain = HubKeyChain.safeParse(rotations),
			device = HubKeyContext.safeParse(context);
		if (!chain.success || !device.success) return false;
		const { epoch, server } = device.data;
		let { hub } = device.data;
		const seen = new Set([hub]);
		for (const { oldKey, statement, signature } of chain.data) {
			if (hubOf(oldKey) !== hub) return false;
			const signed = openTypedStatement(
				"hub-key-rotate.v1",
				fromBase64Url(statement) as Uint8Array,
				signature,
				oldKey,
			);
			if (signed?.hub !== hub || signed.epoch !== epoch || signed.keyUse !== "identity")
				return false;
			hub = hubOf(signed.newKey);
			if (seen.has(hub)) return false;
			seen.add(hub);
		}
		return hub === server;
	} catch {
		return false;
	}
}

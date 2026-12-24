import * as z from "zod";
import { EmailAddress } from "../entities/common.ts";
import { DisplayName } from "../pairing.ts";
import { Ulid } from "../scalars.ts";

// Where an AI credential's sign-in runs: in a browser on the hub's machine, or on this desktop,
// which hands the credential to the hub.
export type AiCredentialFlow = "hub" | "transfer";

export interface AdminAiConnectSubject {
	readonly instance: string;
	readonly name: string;
	readonly flow: AiCredentialFlow;
	readonly enablePlan: boolean;
	readonly account: string | null;
}
export const AdminAiConnectSubject: z.ZodType<AdminAiConnectSubject> = z
	.strictObject({
		instance: Ulid,
		name: DisplayName,
		flow: z.enum(["hub", "transfer"]),
		enablePlan: z.boolean(),
		account: EmailAddress.nullable(),
	})
	.meta({
		id: "draftyak.device-api.AdminAiConnectSubject",
		description:
			"The AI instance an ai.credential-connect operation signs in, the name the hub shows for " +
			"it, where the sign-in runs (hub: in a browser on the hub's machine; transfer: on this " +
			"desktop, which hands the credential to the hub), whether it turns plan usage on, and the " +
			"address of the account the hub knows for it, or null on a first sign-in or when it knows " +
			"none. It holds no host, credential, PIN or code.",
	});

export interface AdminAiDisconnectSubject {
	readonly instance: string;
	readonly name: string;
	readonly account: string | null;
}
export const AdminAiDisconnectSubject: z.ZodType<AdminAiDisconnectSubject> = z
	.strictObject({ instance: Ulid, name: DisplayName, account: EmailAddress.nullable() })
	.meta({
		id: "draftyak.device-api.AdminAiDisconnectSubject",
		description:
			"The AI instance an ai.credential-disconnect operation signs out, the name the hub shows " +
			"for it, and the address of the account the hub knows for it, or null when it knows none. " +
			"It holds no host, credential, PIN or code.",
	});

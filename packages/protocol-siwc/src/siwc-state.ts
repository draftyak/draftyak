import * as z from "zod";

// The hub's answer to a read of one instance's sign-in (M7.S7), which the app and the web show.
// Its objects are strict, so no token, code, ID token or client can ride along.

export type SiwcNotice =
	| { readonly kind: "revoke-unconfirmed" | "restored" }
	| { readonly kind: "transfer-expired"; readonly signInMayHaveFinished: boolean };

/**
 * How the device that asks would sign in: from the sidecar's own app, from the app on the hub's
 * computer, by a transfer, or with the CLI command. Null for a caller that can't sign in.
 */
export type SiwcSignInPath = "hub" | "hub-app" | "transfer" | "cli";

export interface SiwcState {
	readonly signIn: "none" | "declined" | "signed-out" | "signed-in" | "reauth-required";
	readonly planUsage: "on" | "off";
	readonly account: string | null;
	readonly notice: SiwcNotice | null;
	readonly path: SiwcSignInPath | null;
}

export const SiwcState: z.ZodType<SiwcState> = z.strictObject({
	signIn: z.enum(["none", "declined", "signed-out", "signed-in", "reauth-required"]),
	planUsage: z.enum(["on", "off"]),
	// The form the hub stores: visible ASCII, its first '@' after the first character.
	account: z
		.string()
		.min(3)
		.max(254)
		.regex(/^[!-?A-~]+@[!-~]*$/)
		.nullable(),
	notice: z
		.discriminatedUnion("kind", [
			z.strictObject({ kind: z.enum(["revoke-unconfirmed", "restored"]) }),
			z.strictObject({ kind: z.literal("transfer-expired"), signInMayHaveFinished: z.boolean() }),
		])
		.nullable(),
	path: z.enum(["hub", "hub-app", "transfer", "cli"]).nullable(),
});

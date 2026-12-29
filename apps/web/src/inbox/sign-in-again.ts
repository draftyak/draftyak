import type { AccountsRecord } from "./accounts-controller.ts";

export type SignInReason = NonNullable<AccountsRecord["signInNeeded"]>;

/** What an account needs whose status doesn't say that it is signed out, for each reason. */
export const SIGN_IN_AGAIN: Readonly<Record<SignInReason, string>> = {
	// The hub starts no sign-in while the plugin waits for its approval, as each does after a restore.
	restored:
		"Sign in again: this hub was restored from a backup. If the plugin of this account still waits for approval, approve it first, under Plugins.",
};
/** The way there, for a view that can't start a sign-in itself. */
export const SIGN_IN_PLACE =
	"You sign in under Accounts in the desktop app. No messages arrive before that.";

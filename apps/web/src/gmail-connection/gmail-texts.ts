import type { Account } from "@draftyak/protocol/entities/account";
import type { DesktopErrorCode } from "../desktop/desktop-platform.ts";
import type {
	GmailFlowCleanup,
	GmailFlowPhase,
	GmailFlowReason,
	MailState,
} from "./gmail-records.ts";
import type { GmailSignInAction } from "./sign-in-state.ts";

export const MODES: Readonly<Record<Account["mode"], string>> = {
	full: "Full access",
	read_only: "Read-only",
};
/** What the hub may do in a mailbox, in one sentence for each mode. */
export const MODE_MEANINGS: Readonly<Record<Account["mode"], string>> = {
	full: "The hub reads the mailbox, sorts it as you ask, and sends or schedules what you approve.",
	read_only:
		"The hub only reads the mailbox. It cannot send or schedule from it, or change anything in it.",
};

export const ACCOUNT_STATES: Readonly<Record<Account["status"], string>> = {
	active: "Connected.",
	paused: "Paused. The hub fetches nothing for it until the cause is gone.",
	credential_lost: "Signed out. The hub has no permission for it any more.",
	disconnecting: "Being disconnected. The hub is deleting what it keeps of it.",
};

const LASTING =
	"If that takes hours, check the internet connection, your Google app and whether sync is paused.";
/** What is said of an active mailbox instead, as its mail may still be out of date. */
export const MAIL_STATES: Readonly<Record<MailState, string>> = {
	current: ACCOUNT_STATES.active,
	first: `Not up to date yet. The hub has not finished fetching its mail for the first time. ${LASTING}`,
	behind: `Not up to date. The hub catches up by itself as soon as it can. ${LASTING}`,
	refused:
		"Not up to date. The hub no longer fetches its mail, because Google refuses its sign-in. " +
		"Sign in again.",
	"too-much":
		"Not up to date. The hub no longer fetches its mail, because the days you chose hold too much. " +
		"Disconnect it and add it again with fewer days.",
	stopped: "Not up to date. The hub no longer fetches its mail. Sign in again to start it anew.",
	unclear:
		"Connected. Whether its mail is up to date cannot be said, because the hub's clock and this " +
		"device's clock differ.",
	unknown: "Connected. The hub did not say whether its mail is up to date.",
};

/** null: not answered yet. Google tells the hub nothing about it, so only the owner knows. */
export type GoogleAppState = "testing" | "published" | "unknown";
export const GOOGLE_APP_STATES: readonly GoogleAppState[] = ["testing", "published", "unknown"];
export const GOOGLE_APPS: Readonly<Record<GoogleAppState, string>> = {
	testing: "In testing",
	published: "Published",
	unknown: "I don't know",
};
export const GOOGLE_APP_MEANINGS: Readonly<Record<GoogleAppState, string>> = {
	testing: "Google ends every sign-in after seven days. You then have to sign in again here.",
	published: "Google sets no such end. It may first warn you that it has not checked your app.",
	unknown:
		"The Google Cloud console shows it as the publishing status of your app. " +
		"If it is in testing, Google ends the sign-in after seven days.",
};

export const PHASES: Readonly<Record<GmailFlowPhase, string>> = {
	"awaiting-client": "Choose the client file of your Google app in the desktop app's own window.",
	ready: "The desktop app is about to open your browser.",
	"awaiting-google": "Sign in to Google in the browser that the desktop app opened.",
	exchanging: "The hub is checking the sign-in with Google.",
	review: "Google agreed. Nothing is connected until you approve it with your PIN.",
	connected: "The hub may use the mailbox now and starts to fetch its mail.",
	failed: "The sign-in ended and connected nothing.",
};

export const REASONS: Readonly<Record<GmailFlowReason, string>> = {
	expired: "It was not finished in time. A sign-in has to be finished within ten minutes.",
	cancelled: "It was cancelled.",
	denied: "Access was refused on Google's page.",
	"authorization-refused":
		"Google did not accept the request. Check your Google app and its client file.",
	"callback-refused":
		"What came back from the browser did not belong to this sign-in, so the hub refused it.",
	"exchange-failed": "The hub could not finish the sign-in with Google.",
	"scope-refused":
		"Google did not grant exactly what you chose here. Allow everything that Google's page lists.",
	"profile-refused": "The hub could not learn from Google which mailbox signed in.",
	"wrong-mailbox":
		"You signed in to another mailbox than the one of this account. Choose the right one at Google.",
	"already-connected":
		"This mailbox is connected here already. To renew its sign-in, sign in again at its account. " +
		"If it is being disconnected, wait until it is gone and then add it again.",
	"device-changed": "What this device may do changed during the sign-in.",
	"account-changed": "The account changed during the sign-in.",
	"installation-changed": "The Gmail plugin changed during the sign-in.",
	"store-failed": "The hub could not save the sign-in.",
	interrupted: "The hub stopped before the sign-in was finished.",
};

/** What became of the permission that a sign-in which failed had got from Google. */
export const CLEANUPS: Readonly<Record<GmailFlowCleanup, string>> = {
	none: "The hub has no permission from Google left over from it.",
	pending: "The hub is still ending the permission it got from Google.",
	revoked: "The hub ended the permission it got from Google.",
	unconfirmed:
		"The permission may still exist at Google. The hub could not make sure that it ended.",
	kept: "The mailbox you signed in to was connected here, so the hub left its permission alone.",
};
/** The same for a sign-in that succeeded: the permission is the one of the app used before. */
export const REPLACED_CLEANUPS: Readonly<Record<GmailFlowCleanup, string>> = {
	none: "",
	pending: "The hub is still ending the permission of the Google app you used before.",
	revoked: "The hub ended the permission of the Google app you used before.",
	unconfirmed:
		"The hub no longer uses the permission of the Google app you used before, " +
		"but it may still exist at Google.",
	kept: "",
};
/** Said once the hub has left either open for longer than it ever needs. */
export const STALLED: string =
	"The hub should have finished this by now, so you need not wait for it. " +
	"A permission that you gave at Google may still exist there.";
const AT_GOOGLE =
	"You can end it yourself: open your Google Account, go to Security, then to your connections to " +
	"third-party apps and services, ";
// The hub leaves a permission alone when another mailbox may work through it.
export const END_AT_GOOGLE: string =
	`${AT_GOOGLE}choose your Google app and remove its access. That also signs out ` +
	"any mailbox here that uses the same app with the same Google Account.";
export const END_REPLACED_AT_GOOGLE: string = `${AT_GOOGLE}choose the app you used before, not the present one, and remove its access.`;

type Refusal = DesktopErrorCode | "STALE";
const NOT_ANSWERED =
	"The hub gave no answer, so it may have happened or not. What is shown here was read again.";
const RIGHTS_CHANGED = "What this device may do has changed. Check it and try again.";
const WRONG_ANSWER =
	"The hub's last answer failed its checks. What is shown here was read again after that.";
export const REFUSALS: Readonly<Record<GmailSignInAction, Readonly<Record<Refusal, string>>>> = {
	start: {
		INVALID_REQUEST: "The hub did not accept these choices. The name may be in use already.",
		FORBIDDEN: "The hub does not let this device start a sign-in.",
		NOT_FOUND:
			"The hub cannot start this sign-in. The account may be gone, or this hub has no Gmail sign-in.",
		INVALID_RESPONSE: WRONG_ANSWER,
		UNAVAILABLE:
			"The hub cannot start a sign-in now. Another one may still be running or ending, on another " +
			"device too, or the Gmail plugin is off.",
		UNREACHABLE: NOT_ANSWERED,
		STALE: RIGHTS_CHANGED,
	},
	cancel: {
		INVALID_REQUEST: "The hub did not cancel the sign-in.",
		FORBIDDEN: "The hub does not let this device cancel the sign-in.",
		NOT_FOUND: "This sign-in is no longer the newest one, so it was not cancelled here.",
		INVALID_RESPONSE: WRONG_ANSWER,
		UNAVAILABLE:
			"The hub cannot cancel the sign-in now. It ends by itself within ten minutes of its start.",
		UNREACHABLE: NOT_ANSWERED,
		STALE: RIGHTS_CHANGED,
	},
};

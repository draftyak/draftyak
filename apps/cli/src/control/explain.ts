const SENTENCES: Readonly<Record<string, string>> = Object.freeze({
	NO_TERMINAL:
		"This command asks questions, so it needs a terminal. It takes no PIN or code from a pipe or a file.",
	INTERRUPTED: "Stopped. Nothing was changed.",
	NOT_AGREED: "Nothing was changed.",
	ENTRY_INVALID: "That isn't what was asked for. Nothing was changed.",
	DATA_DIR_INVALID: "There is no such data folder.",
	DATA_DIR_NOT_PRIVATE:
		"This data folder belongs to another account or is open to others. Nothing was sent.",
	ACCESS_REFUSED:
		"This account isn't allowed to reach the hub of this data folder. Nothing was sent.",
	HUB_NOT_FOUND: "No hub answers for this data folder.",
	HUB_UNVERIFIED: "What answered isn't this data folder's hub. Nothing was sent.",
	HUB_BUSY: "The hub didn't take the request. Nothing was sent; try again in a moment.",
	HUB_NO_ANSWER: "The hub gave no proper answer. Look what happened before you try again.",
	HUB_LOCKED: "The hub is locked. Unlock it in the app first.",
	TIMED_OUT: "The hub took too long. Look what happened before you try again.",
	OUTBOX_UNKNOWN: "The hub doesn't know this message.",
	OUTBOX_SENDING: "This message is already being sent, so it can't be cancelled.",
	OUTBOX_UNCERTAIN:
		"The hub doesn't know whether this message went out, so it can't be cancelled here.",
	OUTBOX_OVER: "This message isn't waiting to be sent any more.",
	DEVICE_UNKNOWN: "The hub doesn't know this device.",
	DEVICE_REVOKED: "This device was revoked. Pair it again as a new device.",
	CANDIDATE_NOT_PENDING:
		"This device isn't waiting for confirmation, or its pairing has ended. Pair it again.",
	CANDIDATE_INVALID: "This device can't be confirmed here.",
	STATEMENT_MISMATCH:
		"The digits don't match the hub's. Don't confirm this device; start its pairing again.",
	PIN_INVALID: "The PIN is wrong.",
	PIN_LOCKED: "Too many wrong PINs. Wait before you try again.",
	NOT_BOOTSTRAPPED: "This hub hasn't been set up yet.",
	LAST_APPROVER:
		"This is the only device that can approve. It can be revoked here once a recovery is under way.",
	APPROVER_EXISTS: "Another device can still approve, so a recovery can't add one.",
	RECOVERY_UNAVAILABLE: "This hub has no recovery code.",
	RECOVERY_CODE_INVALID: "The recovery code is wrong.",
	RECOVERY_NOT_STARTED: "No recovery is under way.",
	RECOVERY_WAITING: "The recovery is still waiting.",
});

/** One fixed sentence for each code; an unknown code is never shown. */
export function explain(code: string): string {
	const sentence = Object.hasOwn(SENTENCES, code) ? SENTENCES[code] : undefined;
	return sentence ?? "The hub refused or couldn't do this.";
}

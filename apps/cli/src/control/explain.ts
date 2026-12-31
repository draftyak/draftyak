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
	HUB_NOT_FOUND:
		"The hub of this data folder isn't running, or it hasn't been unlocked yet. Open the app on this computer. If it is open and unlocked, check the folder's name, or start the app again.",
	RUN_FOLDER_INVALID:
		"What is called run in this data folder isn't a folder, so no hub can be reached there. Nothing was sent.",
	HUB_KEY_INVALID:
		"The hub's key file in this data folder is damaged. Start the hub again; it then writes a new one. Nothing was sent.",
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
	APPROVER_EXISTS:
		"Another device can still approve, so a recovery can't add one. If that is the lost one, end its access first: draftyak device revoke <device id>.",
	RECOVERY_UNAVAILABLE: "This hub has no recovery code.",
	RECOVERY_CODE_INVALID: "The recovery code is wrong.",
	RECOVERY_NOT_STARTED: "No recovery is under way.",
	RECOVERY_WAITING: "The recovery is still waiting. draftyak recovery status says for how long.",
	RECOVERY_WINDOW_USED:
		"This recovery has had its only pairing window. If the new device paired in it, go on with draftyak recovery complete. If not, stop this recovery and start a new one.",
	WINDOW_UNAVAILABLE:
		"No address is open where another device could reach the hub, so the window stays closed and isn't used up. Connect this computer to its usual network and try again, or pair the app on this computer: draftyak recovery pair-here.",
});

/** One fixed sentence for each code; an unknown code is never shown. */
export function explain(code: string): string {
	const sentence = Object.hasOwn(SENTENCES, code) ? SENTENCES[code] : undefined;
	return sentence ?? "The hub refused or couldn't do this.";
}

export type Reasons = readonly (readonly [codes: readonly string[], text: string])[];

export function wordsByCode(reasons: Reasons): ReadonlyMap<string, string> {
	return new Map(reasons.flatMap(([codes, text]) => codes.map((code) => [code, text] as const)));
}

const UNTOUCHED = "Your messages and drafts stay where they are.";
/** The app puts no backup in the place of a hub's files, so its owner has to move these away first. */
const makeRoom = (aim: string): string =>
	`To ${aim}, quit DraftYak and move its folder named draftyak to another place. It is in your user folder: under AppData\\Local on Windows, under Library/Application Support on a Mac and under .local/share on Ubuntu. Then open DraftYak again and go on from its first screen.`;
export const FROM_BACKUP: string = `${makeRoom("bring your hub back from a backup")} Once the backup is being brought back, the hub in the moved folder can't be opened any more.`;

/** Every known reason why no hub is there, in the owner's words, with what helps. */
const REASONS: Reasons = [
	[
		["UNICODE_VERSION", "NATIVE_BINDING_MISSING", "SIDECAR_FILES_UNAVAILABLE"],
		`A part of DraftYak is missing or doesn't fit this computer. Install DraftYak again. ${UNTOUCHED}`,
	],
	[
		["APP_FILES_CHANGED"],
		`DraftYak's own files are being replaced, or some of them are missing. Once they are complete, DraftYak closes and opens again by itself, but not while a reply isn't saved or its other window is open. If this stays, quit DraftYak and open it again. If that doesn't help, install DraftYak again. ${UNTOUCHED}`,
	],
	[
		["SIDECAR_START_FAILED"],
		`The hub's own program couldn't be started. A security program may have stopped it: allow DraftYak there, or install it again. ${UNTOUCHED}`,
	],
	[
		[
			"LAUNCH_ARGUMENTS",
			"SESSION_OPTIONS",
			"CONTEXT_OPTIONS",
			"SIDECAR_BOOTSTRAP_LENGTH",
			"SIDECAR_DERIVATION_FAILED",
			"SIDECAR_INPUT_BOUNDS",
			"SIDECAR_INPUT_CONSUMER",
			"SIDECAR_INPUT_FORMAT",
			"SIDECAR_INPUT_IO",
			"SIDECAR_INPUT_OPTIONS",
			"SIDECAR_INPUT_ORDER",
			"SIDECAR_INPUT_SOURCE",
			"SIDECAR_INPUT_STATE",
			"SIDECAR_INPUT_STOPPED",
			"SIDECAR_INPUT_TRUNCATED",
			"SIDECAR_OUTPUT_LOST",
			"SIDECAR_OUTPUT_VALUE",
			"SIDECAR_RANDOM_UNAVAILABLE",
		],
		`The app and its hub lost touch while the hub was starting. Try again. If it keeps happening, install DraftYak again. ${UNTOUCHED}`,
	],
	[
		["LAUNCH_FLAGS", "KEY_SOURCE_POSTPONED"],
		"A setting of this computer would change how the hub runs, so the hub refused to start. Someone who looks after this computer can remove the environment variable, for example one that begins with NODE_.",
	],
	[
		[
			"DATA_DIR_INVALID",
			"DATA_DIR_LOCK_IO",
			"DESKTOP_PROFILE_UNAVAILABLE",
			"HUB_FOLDER_UNREADABLE",
			"SIDECAR_PROFILE_UNAVAILABLE",
		],
		"The folder with the hub's data can't be used. Check that the disk isn't full and that you may write to your own user folder, then try again.",
	],
	[
		["HUB_FOLDER_NOT_CLEARED"],
		"The files of the old hub couldn't be moved out of the way, so no new hub was started. Nothing was deleted. Another program may have one of them open: restart this computer, then try again.",
	],
	[
		["RESTORE_RUNNING"],
		"Your hub is coming back from a backup right now, in DraftYak's other window. Let that finish, or stop it there.",
	],
	[
		["RESTORE_UNFINISHED"],
		"What an earlier try to bring your hub back left behind couldn't be cleared, so no hub was started. Another program may have one of the files open: restart this computer, then try again.",
	],
	[
		["DATA_DIR_SYNCED"],
		"The folder with the hub's data is inside a folder that another program copies to the cloud. Such copies can damage the database, so the hub didn't start. Leave that folder out of the copies, then try again.",
	],
	[
		["DATA_DIR_OWNERSHIP"],
		"The folder with the hub's data belongs to someone else on this computer, or others may change it, so the hub didn't start. Sign in as the person who set up DraftYak here.",
	],
	[
		["DATA_DIR_LOCKED", "SESSION_ACTIVE", "SIDECAR_ALREADY_RUNNING"],
		"Another DraftYak already uses this hub's data. Quit it, then try again.",
	],
	[
		["HUB_STOP_UNCONFIRMED"],
		"Parts of the last run may still be there, so the hub doesn't start beside them. Restart this computer, then open DraftYak again.",
	],
	[
		["HUB_UNAVAILABLE"],
		`The part of DraftYak that runs the hub has stopped. Quit DraftYak and open it again. ${UNTOUCHED}`,
	],
	[
		["HUB_STORE_UNAVAILABLE", "OPEN_INCOMPLETE", "OPEN_REFUSED"],
		"The hub's database couldn't be opened, or something in it can't be read. Check that the disk isn't full, then try again. If it keeps happening, restart this computer.",
	],
	[
		["HUB_KEY_UNAVAILABLE", "STORE_UNAVAILABLE"],
		"The key for the hub's database couldn't be read. Check that this computer's password store is unlocked, then try again.",
	],
	[
		[
			"HUB_MASTER_KEY_DAMAGED",
			"HUB_MASTER_KEY_MISSING",
			"STORE_CORRUPT",
			"STORE_INVALID_KEY",
			"STORE_MISSING",
			"UNLOCK_REFUSED",
		],
		`The key for the hub's database is missing on this computer or doesn't fit it. That can happen after the password store was reset or the data came from another computer. Nothing was changed. ${FROM_BACKUP}`,
	],
	[
		["STORE_WRITE_FAILED", "STORE_ALREADY_EXISTS", "STORE_INVALID_INPUT"],
		"This computer's password store didn't take the hub's key. Check that it is unlocked, then try again.",
	],
	[
		["HUB_STATE_INCOMPLETE"],
		`The hub's database is missing, although other files of it are there. Nothing was changed. If you have a copy of the whole folder, put that back and try again. ${FROM_BACKUP}`,
	],
	[
		["FIRST_RUN_INTERRUPTED"],
		`The very first start of this hub was cut off, or its database is damaged. Nothing was changed. ${makeRoom("start with a new hub, or bring yours back from a backup")}`,
	],
	[
		["AUDIT_UNAVAILABLE"],
		`The hub's log of what was approved and changed is damaged or can't be read, so the hub didn't start. Try again. If it stays like this, a backup helps. ${FROM_BACKUP}`,
	],
	[
		["IDENTITY_ROTATION_UNAVAILABLE"],
		`What the hub keeps about a change of its own key doesn't fit together, so the hub didn't start. Try again. If it stays like this, a backup helps. ${FROM_BACKUP}`,
	],
	[
		["RECOVERY_CODE_REFUSED"],
		"The hub was set up with a recovery code that this computer doesn't have, so it doesn't start. Trying again doesn't change that. A window of its own offers a new hub in its place. This one has no PIN and no mail yet, so nothing is lost.",
	],
	[
		["HUB_MAINTENANCE"],
		"The hub is busy with a backup or a repair. Wait until that has ended, then try again.",
	],
	[
		["HUB_ENDED_TOO_OFTEN"],
		`The hub started several times and ended each time, so DraftYak stopped trying. Try again. If it keeps happening, restart this computer. ${UNTOUCHED}`,
	],
	[
		[
			"HUB_ALREADY_PAIRED",
			"HUB_ANSWER_INVALID",
			"HUB_PREPARATION_FAILED",
			"HUB_PREPARATION_TIMED_OUT",
			"HUB_REQUEST_INVALID",
			"HUB_TRUST_CHANGED",
			"PAIR_CLAIM_INVALID",
			"PAIR_COMMITMENT_MISMATCH",
			"PAIR_ENCODING",
			"PAIR_EXPIRED",
			"PAIR_INVALID_INPUT",
			"PAIR_PAYLOAD_INVALID",
			"PAIR_PREFIX",
			"PAIR_PROOF_INVALID",
			"PAIR_REVEAL_INVALID",
			"PAIR_ROLE_MISMATCH",
			"PAIR_WINDOW_CLOSED",
		],
		"The hub started, but this computer couldn't connect itself to it. Try again. If it keeps happening, quit DraftYak and open it again.",
	],
	[
		["HUB_PAIRING_NEEDS_RESTART"],
		"The hub started, but connecting this computer to it was cut off halfway. Try again: DraftYak then closes, opens again and begins anew.",
	],
	[
		[
			"HUB_ADDRESS_UNKNOWN",
			"HUB_DISCONNECTED",
			"HUB_TIMED_OUT",
			"HUB_UNANSWERED",
			"HUB_UNREACHABLE",
		],
		"Your hub didn't answer. If it runs on another computer, check that it is on and in the same network. Then try again.",
	],
	[
		["HUB_IDENTITY_MISMATCH", "HUB_KEY_UNTRUSTED", "HUB_KEY_OTHER_HUB"],
		"The hub that answered isn't the one that this app knows, so DraftYak told it nothing. That can happen in a network that isn't yours, or after the hub's data was replaced. If you set up a new hub yourself, let this app forget the old one.",
	],
	[
		["HUB_OTHER_DEVICE", "HUB_EARLIER_EPOCH"],
		"Your hub's data went back to an earlier state, as after an older backup, so it doesn't know this computer as it is now. Before this app can go on, it has to forget the hub.",
	],
	[["HUB_FORGET_UNFINISHED"], "This app began to forget its hub and has to finish that first."],
	[
		["HUB_NOT_PAIRED"],
		"This app isn't connected to a hub yet, or the connection was removed on the hub.",
	],
];

const BY_CODE = wordsByCode(REASONS);

/** After these every start ends the same way until the app forgets the hub that it knows. */
const FORGET_FIRST: ReadonlySet<string | null> = new Set([
	"HUB_EARLIER_EPOCH",
	"HUB_FORGET_UNFINISHED",
	"HUB_IDENTITY_MISMATCH",
	"HUB_KEY_OTHER_HUB",
	"HUB_KEY_UNTRUSTED",
	"HUB_OTHER_DEVICE",
]);

export function forgettingHelps(code: string | null): boolean {
	return FORGET_FIRST.has(code);
}

/** For these the app's setup window says what helps. */
const SETUP_FIRST: ReadonlySet<string | null> = new Set([
	"RECOVERY_CODE_REFUSED",
	"STORE_UNAVAILABLE",
	"STORE_WRITE_FAILED",
]);

export function setupHelps(code: string | null): boolean {
	return SETUP_FIRST.has(code);
}

export function knownFailure(code: string | null): string | undefined {
	return code === null ? undefined : BY_CODE.get(code);
}

/** The rest are the hub's own ways to stop early. Their code tells more than words could. */
export function failureText(code: string | null): string {
	return (
		knownFailure(code) ??
		"The hub stopped before it was ready. Try again. If it keeps happening, restart this computer."
	);
}

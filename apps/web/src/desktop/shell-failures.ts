const UNTOUCHED = "Your messages and drafts stay where they are.";

/** Every known reason why no hub is there, in the owner's words, with what helps. */
const REASONS: readonly (readonly [codes: readonly string[], text: string])[] = [
	[
		["UNICODE_VERSION", "NATIVE_BINDING_MISSING", "SIDECAR_FILES_UNAVAILABLE"],
		`A part of DraftYak is missing or doesn't fit this computer. Install DraftYak again. ${UNTOUCHED}`,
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
			"HUB_FOLDER_UNREADABLE",
			"SIDECAR_PROFILE_UNAVAILABLE",
		],
		"The folder with the hub's data can't be used. Check that the disk isn't full and that you may write to your own user folder, then try again.",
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
		["HUB_KEY_UNAVAILABLE", "STORE_UNAVAILABLE"],
		"The hub's database, or the key for it, couldn't be opened. Check that the disk isn't full and that this computer's password store is unlocked, then try again.",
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
		"The key for the hub's database is missing on this computer or doesn't fit it. That can happen after the password store was reset or the data came from another computer. Nothing was changed. Bring your hub back from a backup.",
	],
	[
		["STORE_WRITE_FAILED", "STORE_ALREADY_EXISTS", "STORE_INVALID_INPUT"],
		"This computer's password store didn't take the hub's key. Check that it is unlocked, then try again.",
	],
	[
		["HUB_STATE_INCOMPLETE"],
		"The hub's database is missing, although other files of it are there. Nothing was changed. Put the whole folder back from a backup, then try again.",
	],
	[
		["FIRST_RUN_INTERRUPTED"],
		"The very first start of this hub was cut off, or its database is damaged. Nothing was changed. If you already used this hub, bring it back from a backup.",
	],
	[
		["RECOVERY_CODE_REFUSED"],
		"The first setup of this hub was cut off, and its recovery code isn't on this computer any more. The hub has no owner and no messages yet, so nothing is lost. It has to be set up anew in an empty data folder.",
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
			"PAIR_EXPIRED",
			"PAIR_INVALID_INPUT",
			"PAIR_PROOF_INVALID",
			"PAIR_REVEAL_INVALID",
			"PAIR_ROLE_MISMATCH",
		],
		"The hub started, but this computer couldn't connect itself to it. Try again. If it keeps happening, quit DraftYak and open it again.",
	],
	[
		["HUB_PAIRING_NEEDS_RESTART"],
		"The hub started, but connecting this computer to it was cut off halfway. Quit DraftYak and open it again, then it begins anew.",
	],
	[
		["PAIR_WINDOW_CLOSED"],
		"This hub already has an owner, so it takes no computer by itself any more, not even its own. Connect this computer again from a device that the hub already trusts.",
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
		"Your hub remembers less than this computer does, as after an older backup. Let this app forget the hub, then connect this computer to it again.",
	],
	[["HUB_FORGET_UNFINISHED"], "This app began to forget its hub and has to finish that first."],
	[
		["HUB_NOT_PAIRED"],
		"This app isn't connected to a hub yet, or the connection was removed on the hub.",
	],
];

const BY_CODE: ReadonlyMap<string, string> = new Map(
	REASONS.flatMap(([codes, text]) => codes.map((code) => [code, text] as const)),
);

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

/** The rest are the hub's own ways to stop early. Their code tells more than words could. */
export function failureText(code: string | null): string {
	return (
		(code === null ? undefined : BY_CODE.get(code)) ??
		"The hub stopped before it was ready. Try again. If it keeps happening, restart this computer."
	);
}

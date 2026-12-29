/**
 * Where a backup is on its way from the PIN to the saved file. "approving" means that the window for
 * the PIN is open, "choosing" that the system asks where to save the file, and "waiting" that the
 * owner has to choose again.
 */
export type BackupStep = "idle" | "approving" | "making" | "choosing" | "waiting" | "saving";

/** All that the native app says about backups. Neither the file nor its place ever gets here. */
export interface BackupState {
	readonly step: BackupStep;
	/** How much of the file is saved, while it is being saved. */
	readonly percent: number | null;
	/** The hub gave no answer, and the app goes on asking. */
	readonly silent: boolean;
	/** How the last backup ended, or why its owner has to choose again. */
	readonly code: string | null;
	/** When this computer last saved a backup of this hub, in milliseconds since 1970. */
	readonly last: number | null;
}

/**
 * The backups of the native app. Each command resolves with the state after it and otherwise rejects
 * with a `DesktopShellError`.
 */
export interface BackupPort {
	state(): Promise<BackupState>;
	/** Opens the trusted window. The backup begins once its owner has confirmed it there. */
	start(): Promise<BackupState>;
	/** Asks again where to save a backup that waits for its place. */
	choose(): Promise<BackupState>;
	/** Ends a backup that is on its way. Nothing of it stays. */
	stop(): Promise<BackupState>;
	/**
	 * Calls back when the native app says that something changed, until the result is called. It
	 * calls back a first time once changes are announced, since one before that was not.
	 */
	watch(changed: () => void): () => void;
}

import type { OwnerSettings } from "@draftyak/protocol/entities/settings";
import type { OwnerSettingsFieldProps } from "./OwnerSettingsField.tsx";

interface SettingsEditorData {
	readonly editor: OwnerSettingsFieldProps & { readonly value: OwnerSettings };
	readonly submission: "idle" | "pending" | "failed";
	/** Local presentation reset after a save that arrived, not a server revision. */
	readonly submissionVersion?: number;
	/** A check that the owner waits for, or one that failed. Any other check isn't shown. */
	readonly refresh?:
		| { readonly status: "pending" }
		| { readonly status: "failed"; readonly retry: () => void | Promise<void> };
}

export type OwnerSettingsState =
	| { readonly status: "loading" }
	| {
			readonly status: "error";
			/** The last save failed, or its answer was lost. The next load shows which. */
			readonly unconfirmed?: true;
			readonly retry: () => void | Promise<void>;
	  }
	| ({
			readonly status: "ready";
			/** The settings in force are the ones that were last saved here. */
			readonly saved?: true;
			/** What the owner last wanted to save. The editor's value stays what is in force. */
			readonly unsaved?: OwnerSettings;
			/** What was in force, or proposed, when the owner wanted that. */
			readonly unsavedOver?: OwnerSettings;
	  } & SettingsEditorData)
	| ({
			readonly status: "setup";
			readonly recoveredAttempt?: true;
			/** Local intent identity, never a server revision or permission. */
			readonly recoveryKey?: object;
	  } & SettingsEditorData);

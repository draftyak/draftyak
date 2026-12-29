import type { KnownPage } from "../desktop/desktop-bridge.ts";
import type { DesktopReviewResult } from "../desktop/desktop-platform.ts";
import { type AiModeSlots, addAiMode, publishAiModes } from "./ai-mode-store.ts";
import type { AddProviderRequest } from "./ai-routing/add-provider.ts";

/** The operations that give an AI instance its credential and take it away, by the hub's names. */
export type AiCredentialOperation = "ai.credential-connect" | "ai.credential-disconnect";
export const AI_CREDENTIAL_OPERATIONS: readonly AiCredentialOperation[] = Object.freeze([
	"ai.credential-connect",
	"ai.credential-disconnect",
]);

/** What the app lends the module. Ids and names go out through it, never an address or a secret. */
export interface AiModuleHost {
	/** The hub's read-only answer about the instance. Rejects if the hub refused or didn't answer. */
	readState(instanceId: string, signal: AbortSignal): Promise<unknown>;
	/** Null in a browser and on a phone, where nothing can be approved. */
	readonly approvals: {
		/** The hub creates the operation, and the approval window shows it. */
		adminOpen(
			kind: AiCredentialOperation,
			ids: readonly [instanceId: string],
		): Promise<DesktopReviewResult>;
	} | null;
	/**
	 * Asks the owner, then opens a page in the system browser, by its name in the app. Null where an
	 * ordinary link does it.
	 */
	readonly openLink: ((page: KnownPage) => Promise<void>) | null;
	/** Only opens the add-provider flow. False when no screen is there to show it. */
	openAddProvider(request: AddProviderRequest): boolean;
}

/** Imports the optional module, whose one function makes the slots of the mode it adds. */
export type AiModuleLoader = () => Promise<{
	readonly default: (host: AiModuleHost) => AiModeSlots;
}>;

let running: object | null = null;

/**
 * Loads the module for the app that starts, until the result is called. The app doesn't wait for it:
 * the AI screens say where its parts belong that they are loading or didn't load. The slots are the
 * page's, so a second start on it loads nothing.
 */
export function startAiModule(load: AiModuleLoader, host: AiModuleHost): () => void {
	if (running !== null) return () => {};
	const run = {};
	let release = (): void => {};
	running = run;
	publishAiModes({ module: "loading" });
	void (async () => {
		try {
			const { default: slotsFor } = await load();
			if (running !== run) return;
			release = addAiMode(slotsFor(host));
			publishAiModes({ module: "loaded" });
		} catch {
			// The owner reads that the parts are missing, never the error.
			if (running === run) publishAiModes({ module: "failed" });
		}
	})();
	return () => {
		if (running !== run) return;
		running = null;
		release();
		publishAiModes({ module: "none" });
	};
}

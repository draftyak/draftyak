/** Hub operations by name. The native side owns every path, header and credential. */
export type DesktopOperation =
	| "status"
	| "scheduling"
	| "pageDevices"
	| "listPlugins"
	| "pageAudit"
	| "getOwnerSettings"
	| "putOwnerSettings"
	| "pageAccounts"
	| "getAccount"
	| "getAiInstanceState";

export interface DesktopCall {
	readonly operation: DesktopOperation;
	/** The record to read, or the last id of the page before; null when there is neither. */
	readonly id: string | null;
	/** Owner settings as the typed client serialized them; null for every read. */
	readonly body: Uint8Array | null;
}

export interface DesktopReply {
	readonly status: number;
	readonly body: Uint8Array;
}

/** Ids only: the hub writes the statement and the trusted window shows it. */
export type DesktopReview =
	| {
			readonly kind: "pair-confirm";
			readonly ids: readonly [device: string];
			readonly preset: "desktop";
	  }
	| {
			readonly kind: "plugin.install" | "plugin.upgrade";
			readonly ids: readonly [plugin: string, version: string];
	  }
	| {
			readonly kind: "ai.credential-connect" | "ai.credential-disconnect";
			readonly ids: readonly [instance: string];
	  };

/** A web page that the app knows by name. The native side owns its address. */
export type KnownPage = "manage-usage";

/**
 * What the native app gives this page. Each promise covers the whole call: it settles only after
 * the native work and its cleanup end, also once its signal has aborted.
 */
export interface DesktopBridge {
	request(call: DesktopCall, signal: AbortSignal): Promise<DesktopReply>;
	/** Passes on each event frame as received text. */
	subscribe(
		after: string | null,
		signal: AbortSignal,
		receive: (frame: string) => void,
	): Promise<void>;
	/** Creates the pending operation and opens it; "opened" or a device API error code. */
	openReview(review: DesktopReview, signal: AbortSignal): Promise<string>;
	/**
	 * Asks the owner in the trusted window, then opens the page in the system's browser; "opened",
	 * "declined" or an error code.
	 */
	openPage(page: KnownPage, signal: AbortSignal): Promise<string>;
	close(): Promise<void>;
}

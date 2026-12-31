/** Hub operations by name. The native side owns every path, header and credential. */
export type DesktopOperation =
	| "status"
	| "scheduling"
	| "pageDevices"
	| "listPlugins"
	| "pageAudit"
	| "getOwnerSettings"
	| "putOwnerSettings"
	| "pageConversations"
	| "pageMessages"
	| "getMessageBody"
	| "pageAccounts"
	| "getAccount"
	| "getSchedulingNotice"
	| "acknowledgeSchedulingNotice"
	| "pageScheduledSends"
	| "cancelOutboxItem"
	| "listConversationDrafts"
	| "getCurrentDraft"
	| "pageDraftRevisions"
	| "saveDraftRevision"
	| "startReplyDraft"
	| "discardDraft"
	| "requestDraftSend"
	| "pageOutboxItems"
	| "getOutboxItem"
	| "listAiInstances"
	| "getAiInstanceState"
	| "createAiInstance"
	| "changeAiInstance"
	| "removeAiInstance"
	| "getAccountRouting"
	| "chooseAccountProvider"
	| "withdrawProvider"
	| "stopAutoDraft"
	| "askForDraft"
	| "getDraftRun"
	| "stopDraftRun";

export interface DesktopCall {
	readonly operation: DesktopOperation;
	/** The record to read, change or list from, or the last id of the page before; null without one. */
	readonly id: string | null;
	/**
	 * Where a further page starts: the hub's cursor for older mail, the last id for older sends or,
	 * for a draft's revisions, the number of the one before it. `withdrawProvider` has a second id
	 * here: `id` is the account, and this is the provider. Null for every other call.
	 */
	readonly before: string | null;
	/** What is changed or asked for, as the typed client serialized it; null without any. */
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
			readonly kind: "ai.credential-connect" | "ai.credential-disconnect" | "tool.secret-set";
			readonly ids: readonly [instance: string];
	  }
	| {
			readonly kind: "policy.routing-loosen";
			readonly ids: readonly [account: string, instance: string];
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

/** Where the hub runs: on this computer, or on another one that this app connects to. */
export type ShellMode = "hub" | "connect";

/** The choice as the native app holds it for this session; null until the first one. */
export interface ShellState {
	readonly mode: ShellMode | null;
}

/** What the native app gives the first screen, before there is a hub to ask. */
export interface DesktopShell {
	state(): Promise<ShellState>;
	/** Resolves only when the native app answers that it now holds this mode. */
	selectMode(mode: ShellMode): Promise<ShellState>;
}

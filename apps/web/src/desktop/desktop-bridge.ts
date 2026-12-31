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
	| "searchMail"
	| "pageAccounts"
	/** How current the mail of each Gmail mailbox is. */
	| "pageMailboxes"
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
	/** The native app then carries the sign-in on itself: client file, browser and callback. */
	| "startGmailFlow"
	| "getGmailFlow"
	| "cancelGmailFlow";

export interface DesktopCall {
	readonly operation: DesktopOperation;
	/** The record to read, change or list from, or the last id of the page before; null without one. */
	readonly id: string | null;
	/**
	 * Where a further page starts: the hub's cursor for older mail, the last id for older sends or,
	 * for a draft's revisions, the number of the one before it. Null for every other call.
	 */
	readonly before: string | null;
	/**
	 * Owner settings, a search or a change to a draft as the typed client serialized it, or a Gmail
	 * sign-in's choices as JSON; null for every other operation.
	 */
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
			readonly kind: "account.connect" | "account.disconnect";
			readonly ids: readonly [account: string];
	  };

/**
 * What the native app gives this page. Each promise covers the whole call: it settles only after
 * the native work and its cleanup end, also once its signal has aborted.
 */
export interface DesktopBridge {
	/**
	 * Fails when the hub takes too long. After a minute the page goes on without the answer to a
	 * sign-in's start or cancellation.
	 */
	request(call: DesktopCall, signal: AbortSignal): Promise<DesktopReply>;
	/** Passes on each event frame as received text. */
	subscribe(
		after: string | null,
		signal: AbortSignal,
		receive: (frame: string) => void,
	): Promise<void>;
	/** Creates the pending operation and opens it; "opened" or a device API error code. */
	openReview(review: DesktopReview, signal: AbortSignal): Promise<string>;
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

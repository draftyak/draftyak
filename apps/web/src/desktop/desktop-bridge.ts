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
	| "getOutboxItem";

export interface DesktopCall {
	readonly operation: DesktopOperation;
	/** The record to read, change or list from, or the last id of the page before; null without one. */
	readonly id: string | null;
	/**
	 * Where a further page starts: the hub's cursor for older mail, the last id for older sends or,
	 * for a draft's revisions, the number of the one before it. Null for every other call.
	 */
	readonly before: string | null;
	/** Owner settings or a change to a draft as the typed client serialized it; null otherwise. */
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
			readonly kind: "device-revocation";
			readonly ids: readonly [device: string];
	  }
	| {
			readonly kind: "plugin.install" | "plugin.upgrade";
			readonly ids: readonly [plugin: string, version: string];
	  }
	| {
			readonly kind: "send";
			readonly ids: readonly [outboxItem: string];
	  };

/**
 * What the native app gives this page. Each promise covers the whole call: it settles only after
 * the native work and its cleanup end, also once its signal has aborted. A call that brings no
 * answer rejects with an error whose `code` is the native app's fixed one.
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
	close(): Promise<void>;
}

/** Where the hub runs: on this computer, or on another one that this app connects to. */
export type ShellMode = "hub" | "connect";

/**
 * What the hub on this computer is doing. It is also "off" while the hub runs on another one. While
 * it is "opening" it checks its database, for minutes maybe.
 */
export type ShellHub = "off" | "starting" | "opening" | "ready" | "waiting" | "failed";

/**
 * What this computer is to its hub, wherever that runs. "locked" means that its keys can't be used
 * or that forgetting the hub isn't finished. "changed" means that the hub doesn't know this computer
 * any more or that another hub answers.
 */
export type ShellDevice = "none" | "unconfirmed" | "confirmed" | "locked" | "changed";

/** What the native app reports about itself. It picks a screen and grants nothing. */
export interface ShellState {
	/** The owner's choice as the native app holds it; null until the first one. */
	readonly mode: ShellMode | null;
	readonly hub: ShellHub;
	/** The fixed code for what went wrong last, if anything did. */
	readonly code: string | null;
	readonly device: ShellDevice;
}

/**
 * What the native app gives this page itself, before and beside the hub. Each command resolves with
 * the state after it and otherwise rejects with a `DesktopShellError`.
 */
export interface DesktopShell {
	state(): Promise<ShellState>;
	/** Resolves only when the native app answers that it now holds this mode. */
	selectMode(mode: ShellMode): Promise<ShellState>;
	/** Starts the hub again after a failure. */
	retry(): Promise<ShellState>;
	/** Opens the trusted window for the PIN. */
	openSetup(): Promise<ShellState>;
	/** Opens the trusted window that brings a hub back from a backup. */
	openRestore(): Promise<ShellState>;
	/** Opens the trusted window for connecting to another hub. */
	openPairing(): Promise<ShellState>;
	/** Opens the trusted window that asks before this app forgets its hub. */
	forget(): Promise<ShellState>;
	/**
	 * Calls back when the native app says that its state changed, until the result is called. It
	 * calls back a first time once changes are announced, since one before that was not.
	 */
	watch(changed: () => void): () => void;
}

/** A command that the native app refused. The fixed code is all that it says. */
export class DesktopShellError extends Error {
	readonly code: string;

	constructor(code: string) {
		super("Native app call failed");
		this.name = "DesktopShellError";
		this.code = code;
	}
}

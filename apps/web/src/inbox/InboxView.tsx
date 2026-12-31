import type { Account } from "@draftyak/protocol/entities/account";
import type { MessageBody as MessageBodyAnswer } from "@draftyak/protocol/inbox-api";
import {
	type FocusEvent,
	type ReactElement,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { MessageBodyPresentation } from "../conversation/ConversationView.tsx";
import type {
	ConversationController,
	ConversationSnapshot,
	MessageBodyState,
} from "../conversation/conversation-controller.ts";
import { MailAttachments } from "../conversation/MailAttachments.tsx";
import { MessageBody } from "../conversation/MessageBody.tsx";
import type { OlderPages, PagesRefresh } from "../platform/newest-pages.ts";
import type { ConversationsController } from "./conversations-controller.ts";
import {
	InboxWorkspace,
	type InboxWorkspaceAccounts,
	type InboxWorkspaceComposer,
	type InboxWorkspaceProps,
} from "./InboxWorkspace.tsx";
import type { ListPlace } from "./list-place.ts";
import { MailSearchField, MailSearchResults } from "./MailSearch.tsx";
import type {
	MailSearchController,
	MailSearchHit,
	MailSearchSnapshot,
} from "./mail-search-controller.ts";
import { displayTime } from "./presentation.ts";
import "./inbox-view.css";

export type KnownAccounts = Extract<InboxWorkspaceAccounts, { readonly status: "ready" }>;

export interface InboxViewProps {
	readonly accounts: InboxWorkspaceAccounts;
	/** What was known before, for a view that opens while the accounts are read or can't be. */
	readonly lastAccounts?: KnownAccounts | undefined;
	/** With this the list of conversations comes back where it was left. */
	readonly listPlace?: ListPlace | undefined;
	readonly selectedAccountId: Account["id"] | null;
	readonly onSelectAccount: (id: Account["id"]) => void;
	/** The controllers belong to the caller, who also closes them. */
	readonly conversations: ConversationsController;
	readonly conversation: ConversationController;
	/** With this the owner searches the whole mail of an email account. */
	readonly search?: MailSearchController;
	/** The reply draft of the open conversation. One for another conversation counts as loading. */
	readonly composer?: InboxWorkspaceComposer;
	/** Asked before the owner leaves the open conversation. False keeps it open. */
	readonly confirmLeave?: () => Promise<boolean>;
}

interface PageWords {
	readonly more: string;
	readonly loading: string;
	readonly failed: string;
	readonly old: string;
	readonly update: string;
}

const CONVERSATION_WORDS: PageWords = {
	more: "Show more conversations",
	loading: "Loading more conversations",
	failed: "More conversations couldn't be loaded.",
	old: "These conversations may be out of date.",
	update: "Update conversations",
};
const MESSAGE_WORDS: PageWords = {
	more: "Show older messages",
	loading: "Loading older messages",
	failed: "Older messages couldn't be loaded.",
	old: "These messages may be out of date.",
	update: "Update messages",
};
const SEARCH_WORDS: PageWords = {
	more: "Show more results",
	loading: "Loading more results",
	failed: "More results couldn't be loaded.",
	old: "These results may be out of date.",
	update: "Update results",
};

const NO_SEARCH: MailSearchSnapshot = Object.freeze({ status: "none", accountId: null, text: "" });
const noSearch = (): MailSearchSnapshot => NO_SEARCH;
const nothingToFollow = (): (() => void) => () => {};
const NOTHING_OPEN: ConversationSnapshot = Object.freeze({ status: "none", conversation: null });
const REPLY = ".inbox-workspace__composer";
const PANES = `.mail-search__results, .inbox-workspace__list, .inbox-workspace__detail, ${REPLY}, .inbox-view`;

/** The hub fetches no older mail, however many days of history the owner chose. */
const MAIL_DAYS = 7;
const NOT_LISTED =
	"Some mail is only in Gmail: what was more than seven days old when your hub found it, " +
	"mail over 5 MB, and what goes beyond 1,000 mails or 256 MB in a week.";

function accountNote(account: Account, empty: boolean): string | undefined {
	const { channel, historyLimitDays } = account;
	const days = channel === "email" ? Math.min(MAIL_DAYS, historyLimitDays) : historyLimitDays;
	switch (account.status) {
		case "paused":
			return "This account is paused, so new messages don't arrive until it runs again.";
		case "credential_lost":
			return `This account is disconnected: reconnect it by ${displayTime(account.deletionDeadline).text}, or its messages are deleted here.`;
		case "disconnecting":
			return "This account is being removed together with its messages.";
		case "active":
			return empty
				? `This account has no messages yet: those of the last ${days === 1 ? "day" : `${days} days`} and new ones appear here by themselves.`
				: undefined;
	}
}

function PageControls({
	older,
	refresh,
	words,
	onOlder,
	onUpdate,
}: {
	readonly older: OlderPages;
	readonly refresh: PagesRefresh;
	readonly words: PageWords;
	readonly onOlder: () => void;
	readonly onUpdate: () => void;
}): ReactElement {
	return (
		<div className="inbox-view__pages">
			{older !== "none" && (
				// It stays a button while it loads, because it has the focus then.
				<button
					type="button"
					aria-disabled={older === "loading" ? true : undefined}
					onClick={onOlder}
				>
					{words.more}
				</button>
			)}
			{older === "loading" && <p role="status">{words.loading}</p>}
			{older === "failed" && <p role="alert">{words.failed}</p>}
			{refresh === "pending" && <p className="inbox-view__updating">Updating</p>}
			{refresh === "failed" && (
				<>
					<p role="alert">{words.old}</p>
					<button type="button" onClick={onUpdate}>
						{words.update}
					</button>
				</>
			)}
		</div>
	);
}

function MessageContent({ message }: { readonly message: MessageBodyAnswer }): ReactElement {
	const { body, bodyRefusal } = message;
	const attachments = useMemo(
		() =>
			message.attachments.map(({ filename, ...attachment }) =>
				filename === null ? attachment : { ...attachment, filename },
			),
		[message],
	);
	return (
		<>
			{bodyRefusal === null && body.removals.truncated > 0 && (
				<p>This message is shortened. Its end isn't shown.</p>
			)}
			<MessageBody content={bodyRefusal === null ? { body } : { body, bodyRefusal }} />
			<MailAttachments attachments={attachments} />
		</>
	);
}

function bodyPresentation(
	body: MessageBodyState | null,
	retry: () => void,
): MessageBodyPresentation | null {
	if (body === null) return null;
	const { messageId } = body;
	switch (body.status) {
		case "loading":
			return { messageId, status: "pending" };
		case "ready":
			return {
				messageId,
				status: "ready",
				content: <MessageContent key={messageId} message={body.message} />,
			};
		case "missing":
			return {
				messageId,
				status: "ready",
				content: <p role="alert">This message is no longer available.</p>,
			};
		case "error":
			return {
				messageId,
				status: "ready",
				content: (
					<>
						<p role="alert">The message couldn't be loaded.</p>
						<button type="button" onClick={retry}>
							Try again
						</button>
					</>
				),
			};
	}
}

/** The inbox of one account, fed by its controllers. Everything from the hub stays text. */
export function InboxView({
	accounts,
	lastAccounts,
	listPlace,
	selectedAccountId,
	onSelectAccount,
	conversations,
	conversation,
	search,
	composer,
	confirmLeave,
}: InboxViewProps): ReactElement {
	const list = useSyncExternalStore(
		conversations.subscribe,
		conversations.getSnapshot,
		conversations.getSnapshot,
	);
	const detail = useSyncExternalStore(
		conversation.subscribe,
		conversation.getSnapshot,
		conversation.getSnapshot,
	);
	const found = useSyncExternalStore(
		search?.subscribe ?? nothingToFollow,
		search?.getSnapshot ?? noSearch,
		search?.getSnapshot ?? noSearch,
	);
	const ready = accounts.status === "ready" ? accounts : undefined;
	const [lastReady, setLastReady] = useState(ready ?? lastAccounts);
	if (ready !== undefined && ready !== lastReady) setLastReady(ready);
	// The accounts are read again after every event. Meanwhile the last known ones stay.
	const known = ready ?? lastReady;
	const account = known?.items.find(({ id }) => id === selectedAccountId);
	const accountId = account?.id ?? null;
	const mailAccountId = account?.channel === "email" ? account.id : null;
	const accountsKnown = known !== undefined;

	useLayoutEffect(() => {
		if (!accountsKnown) return;
		conversations.selectAccount(accountId);
		search?.selectAccount(mailAccountId);
		if (conversation.getSnapshot().conversation?.accountId !== accountId) conversation.open(null);
	}, [accountsKnown, accountId, mailAccountId, conversations, conversation, search]);

	const root = useRef<HTMLDivElement>(null);
	const focused = useRef<{ readonly element: Element; readonly pane: HTMLElement | null } | null>(
		null,
	);
	useLayoutEffect(() => {
		const last = focused.current;
		if (last === null || last.element.isConnected) return;
		focused.current = null;
		const { activeElement, body } = last.element.ownerDocument;
		if (activeElement !== null && activeElement !== body) return;
		// The focused control went away with its state. The keyboard goes on in the same pane.
		const pane = last.pane?.isConnected ? last.pane : root.current;
		// In a reply that is its start, since the first button can be disabled and the next is far below.
		const target = pane?.matches(REPLY)
			? pane
			: (pane?.querySelector<HTMLElement>('[aria-current="true"]') ??
				pane?.querySelector<HTMLElement>('[tabindex="-1"], button:enabled') ??
				pane);
		target?.focus();
	});

	const rows = list.status === "ready" && list.accountId === accountId ? list : undefined;
	const unavailable =
		list.accountId === accountId && (list.status === "error" || list.status === "missing");
	const open =
		rows !== undefined && detail.conversation?.accountId === accountId ? detail : NOTHING_OPEN;
	const shown =
		rows?.conversations.find((row) => row.id === open.conversation?.id) ?? open.conversation;
	const conversationId = shown?.id ?? null;
	const scope = { accountId, conversationId };

	async function leave(go: () => void): Promise<void> {
		if (confirmLeave === undefined || (await confirmLeave())) go();
	}

	function selectConversation(id: string): void {
		const row = rows?.conversations.find((entry) => entry.id === id);
		if (row !== undefined && id !== conversationId) void leave(() => conversation.open(row));
	}

	function openHit(hit: MailSearchHit): void {
		const go = (): void => conversation.open(hit.conversation, hit.messageId);
		if (hit.conversation.id === conversationId) go();
		else void leave(go);
	}

	function back(): void {
		void leave(() => {
			const panel = root.current?.querySelector<HTMLElement>(".inbox-panel");
			const row = panel?.querySelector<HTMLElement>('[aria-current="true"]');
			(row ?? panel)?.focus();
			conversation.open(null);
		});
	}

	// What was found opens next to the list, so there is nothing to search before the list is there.
	const searched =
		search !== undefined &&
		rows !== undefined &&
		mailAccountId !== null &&
		found.accountId === mailAccountId
			? search
			: undefined;
	const conversationList: InboxWorkspaceProps["conversationList"] = {
		accountId,
		filter: search === undefined || mailAccountId === null,
		search: searched && <MailSearchField text={found.text} onText={searched.setText} />,
		results: searched && found.status !== "none" && (
			<MailSearchResults
				found={found}
				openMessageId={open.status === "ready" ? open.selectedMessageId : null}
				onOpen={openHit}
				onRetry={searched.retry}
				footer={
					found.status === "ready" && (
						<PageControls
							older={found.older}
							refresh={found.refresh}
							words={SEARCH_WORDS}
							onOlder={searched.loadOlder}
							onUpdate={searched.retry}
						/>
					)
				}
			/>
		),
		data:
			rows !== undefined
				? { status: "ready", items: rows.conversations }
				: { status: unavailable ? "error" : "loading" },
		selectedConversationId: conversationId,
		place: listPlace,
		intents: { selectConversation, retry: conversations.retry },
		footer: rows !== undefined && (
			<>
				<PageControls
					older={rows.older}
					refresh={rows.refresh}
					words={CONVERSATION_WORDS}
					onOlder={conversations.loadOlder}
					onUpdate={conversations.retry}
				/>
				{mailAccountId !== null && rows.older === "none" && <p>{NOT_LISTED}</p>}
			</>
		),
	};
	const conversationView: InboxWorkspaceProps["conversationView"] = {
		...scope,
		conversation: shown,
		messages:
			open.status === "ready"
				? { status: "ready", items: open.messages }
				: {
						status: open.status === "error" || open.status === "missing" ? open.status : "loading",
					},
		selectedMessageId: open.status === "ready" ? open.selectedMessageId : null,
		bodyPresentation:
			open.status === "ready" ? bodyPresentation(open.body, conversation.retryBody) : null,
		messagesHeader: open.status === "ready" && (
			<PageControls
				older={open.older}
				refresh={open.refresh}
				words={MESSAGE_WORDS}
				onOlder={conversation.loadOlder}
				onUpdate={conversation.retry}
			/>
		),
		intents: { back, selectMessage: conversation.selectMessage, retry: conversation.retry },
	};
	const reply: InboxWorkspaceComposer =
		composer === undefined
			? { ...scope, status: "none" }
			: composer.accountId === accountId && composer.conversationId === conversationId
				? composer
				: { ...scope, status: "loading" };
	const note = account && accountNote(account, rows?.conversations.length === 0);

	return (
		<div
			ref={root}
			className="inbox-view"
			tabIndex={-1}
			onFocusCapture={({ target }: FocusEvent) => {
				focused.current = { element: target, pane: target.closest<HTMLElement>(PANES) };
			}}
			onBlurCapture={() => {
				focused.current = null;
			}}
		>
			{accounts.status === "error" && known !== undefined && (
				<div className="inbox-view__pages">
					<p role="alert">The accounts may be out of date.</p>
					<button type="button" onClick={() => accounts.retry()}>
						Update accounts
					</button>
				</div>
			)}
			{note !== undefined && <p className="inbox-view__note">{note}</p>}
			<InboxWorkspace
				accounts={known ?? accounts}
				selectedAccountId={accountId}
				onSelectAccount={onSelectAccount}
				conversationList={conversationList}
				conversationView={conversationView}
				composer={reply}
			/>
		</div>
	);
}

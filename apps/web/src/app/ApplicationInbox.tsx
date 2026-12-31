import { type ReactElement, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { DraftPane } from "../composer/DraftPane.tsx";
import type { ReadyAccountsSnapshot } from "../inbox/AccountDirectoryPane.tsx";
import type { AccountsRecord, AccountsSnapshot } from "../inbox/accounts-controller.ts";
import { InboxView, type KnownAccounts } from "../inbox/InboxView.tsx";
import type { InboxWorkspaceAccounts } from "../inbox/InboxWorkspace.tsx";
import { FrameNavigation } from "./AppFrame.tsx";
import type { ApplicationViewProps } from "./Application.tsx";

// A draft doesn't say which message it answers, and all of them are on the same screen.
const SOURCE_BODY = <p>The messages are in the open conversation.</p>;

/** One page of the directory, and the chosen account also when it is on another page. */
function knownAccounts(
	{ accounts }: ReadyAccountsSnapshot,
	chosen: AccountsRecord | null,
): KnownAccounts {
	const items = accounts.map(({ account }) => account);
	if (chosen !== null && !items.some(({ id }) => id === chosen.account.id))
		items.unshift(chosen.account);
	return { status: "ready", items };
}

function inboxAccounts(
	directory: AccountsSnapshot,
	chosen: AccountsRecord | null,
): InboxWorkspaceAccounts {
	if (directory.status === "error") return { status: "error", retry: directory.retry };
	return directory.status === "ready" ? knownAccounts(directory, chosen) : { status: "loading" };
}

/** The inbox with its own choice of account, and the reply draft of the open conversation. */
export function ApplicationInbox({
	lastPage,
	listPlace,
	controller,
	account,
	chooseAccount,
	mail: { conversations, conversation, drafts, suggestions },
}: ApplicationViewProps): ReactElement {
	const { accountDirectory } = controller;
	const leadTo = useContext(FrameNavigation);
	const openProviders = useCallback(() => leadTo("providers"), [leadTo]);
	const directory = useSyncExternalStore(accountDirectory.subscribe, accountDirectory.getSnapshot);
	const open = useSyncExternalStore(conversation.subscribe, conversation.getSnapshot).conversation;
	const accounts = useMemo(() => inboxAccounts(directory, account), [directory, account]);
	const lastAccounts = useMemo(
		() => (lastPage === null ? undefined : knownAccounts(lastPage, account)),
		[lastPage, account],
	);
	const paged = lastPage !== null && (lastPage.afterId !== null || lastPage.nextId !== null);
	return (
		<>
			{paged && <p>Not all accounts are listed here. The settings have the other pages.</p>}
			<DraftPane
				controller={drafts}
				accountId={open?.accountId ?? null}
				conversationId={open?.id ?? null}
				sourceBody={SOURCE_BODY}
				suggestions={suggestions}
				onOpenProviders={openProviders}
				renderInbox={(composer) => (
					<InboxView
						accounts={accounts}
						lastAccounts={lastAccounts}
						listPlace={listPlace}
						selectedAccountId={account?.account.id ?? null}
						onSelectAccount={chooseAccount}
						conversations={conversations}
						conversation={conversation}
						composer={composer}
						confirmLeave={drafts.confirmLeave}
					/>
				)}
			/>
		</>
	);
}

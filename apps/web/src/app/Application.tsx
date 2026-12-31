import { type AnyRouter, RouterProvider } from "@tanstack/react-router";
import {
	type ComponentType,
	createContext,
	type ReactElement,
	useContext,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { ReviewController } from "../approvals/review-controller.ts";
import type { DraftController } from "../composer/draft-controller.ts";
import type { SendRequests } from "../composer/send-request.ts";
import type { ConversationController } from "../conversation/conversation-controller.ts";
import {
	AccountDirectoryPane,
	type ReadyAccountsSnapshot,
} from "../inbox/AccountDirectoryPane.tsx";
import type { AccountsRecord } from "../inbox/accounts-controller.ts";
import type { ConversationsController } from "../inbox/conversations-controller.ts";
import { createListPlace, type ListPlace } from "../inbox/list-place.ts";
import type { MailSearchController } from "../inbox/mail-search-controller.ts";
import type { EventSession } from "../platform/event-session.ts";
import type { HubConnection } from "../platform/hub-connection.ts";
import { SettingsView } from "../settings/SettingsView.tsx";
import { AppFrame } from "./AppFrame.tsx";
import { ApplicationInbox } from "./ApplicationInbox.tsx";
import { ApplicationReview } from "./ApplicationReview.tsx";
import type { ApplicationController } from "./application-controller.ts";
import type { ChosenAccount } from "./chosen-account.ts";
import { LiveUpdatesStatus } from "./LiveUpdatesStatus.tsx";
import type { AppView } from "./router.tsx";
import { UnsavedReplies } from "./UnsavedReplies.tsx";
import "./application.css";

/** The chosen account's mail. The page that made these also refreshes and closes them. */
export interface MailControllers {
	readonly conversations: ConversationsController;
	readonly conversation: ConversationController;
	readonly search: MailSearchController;
	readonly drafts: DraftController;
	/** Asks for a send of a saved reply. The drafts show what became of it. */
	readonly sends: SendRequests;
	readonly review: ReviewController;
}

/** What every view gets, and all it gets. */
export interface ApplicationViewProps {
	readonly controller: ApplicationController;
	readonly mail: MailControllers;
	/** The page of the directory that was read last. It stays while a page is read or can't be. */
	readonly lastPage: ReadyAccountsSnapshot | null;
	/** Where the list of conversations was when the inbox left the screen. */
	readonly listPlace: ListPlace;
	/** The account the owner chose, as the directory last showed it. */
	readonly account: AccountsRecord | null;
	/** Asks first if the open reply has text that isn't saved. */
	readonly chooseAccount: (accountId: string) => Promise<void>;
	/** The live updates stopped, and the page hasn't read everything again since. */
	readonly stale: boolean;
}

export interface ApplicationProps
	extends Omit<ApplicationViewProps, "account" | "lastPage" | "listPlace" | "stale"> {
	readonly chosen: Pick<ChosenAccount, "getSnapshot" | "subscribe">;
	readonly router: AnyRouter;
	/** Asks like chooseAccount before it leaves the inbox. */
	readonly navigate: (view: AppView) => Promise<void>;
	readonly updates: Pick<EventSession, "getState" | "retry"> & Pick<HubConnection, "subscribe">;
	readonly hub: Pick<HubConnection, "getReach" | "subscribe">;
	readonly retry: () => Promise<void>;
}

const VIEWS: Readonly<Record<AppView, ComponentType<ApplicationViewProps>>> = {
	inbox: ApplicationInbox,
	review: ApplicationReview,
	settings: SettingsView,
};

const ViewProps = createContext<ApplicationViewProps | null>(null);

/** One routed view with the props of the application around it. */
export function ApplicationView({ view }: { readonly view: AppView }): ReactElement | null {
	const props = useContext(ViewProps);
	const View = VIEWS[view];
	return props === null ? null : <View {...props} />;
}

/** In a directory with more pages the account can be on another one. */
function isGone(id: string, { accounts, afterId, nextId }: ReadyAccountsSnapshot): boolean {
	return afterId === null && nextId === null && !accounts.some(({ account }) => account.id === id);
}

function HubUnavailable({ retry }: { readonly retry: () => Promise<void> }): ReactElement {
	const [trying, setTrying] = useState(false);

	async function tryAgain(): Promise<void> {
		if (trying) return;
		setTrying(true);
		await retry();
		setTrying(false);
	}

	return (
		<section aria-label="Hub connection">
			<h2>No connection to your hub</h2>
			{trying ? (
				<p role="status">Trying to reach the hub.</p>
			) : (
				<p role="alert">The hub can't be reached. Check that it is running, then try again.</p>
			)}
			<button type="button" onClick={() => void tryAgain()}>
				Try again
			</button>
		</section>
	);
}

export function Application({
	controller,
	mail,
	chosen,
	chooseAccount,
	router,
	navigate,
	updates,
	hub,
	retry,
}: ApplicationProps): ReactElement {
	const { view } = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const updatesState = useSyncExternalStore(updates.subscribe, updates.getState);
	const [stale, setStale] = useState(false);
	const { status } = updatesState.refresh;
	// Updates that are back still have to read what was missed, so only a whole refresh ends this.
	if (stale ? status === "current" : status === "unavailable") setStale(!stale);
	const unreachable = useSyncExternalStore(hub.subscribe, hub.getReach) === "unreachable";
	const account = useSyncExternalStore(chosen.subscribe, chosen.getSnapshot);
	const { accountDirectory } = controller;
	const directory = useSyncExternalStore(accountDirectory.subscribe, accountDirectory.getSnapshot);
	// Both are kept here, because a view that comes back has forgotten what it knew.
	const [listPlace] = useState(createListPlace);
	const [lastPage, setLastPage] = useState<ReadyAccountsSnapshot | null>(null);
	// An account that went away keeps its name here for the text that it leaves behind.
	const [aliases, setAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
	if (directory.status === "ready" && directory !== lastPage) {
		setLastPage(directory);
		const names = directory.accounts.map(({ account }) => [account.id, account.alias] as const);
		setAliases(new Map([...aliases, ...names]));
	}
	const viewProps = useMemo(
		() => ({ controller, mail, lastPage, listPlace, account, chooseAccount, stale }),
		[controller, mail, lastPage, listPlace, account, chooseAccount, stale],
	);
	const content = useRef<HTMLDivElement>(null);
	const wasUnreachable = useRef(false);
	useLayoutEffect(() => {
		const document = content.current?.ownerDocument;
		// The button that had the focus is gone once the hub answers.
		if (wasUnreachable.current && document?.activeElement === document?.body)
			content.current?.focus();
		wasUnreachable.current = unreachable;
	}, [unreachable]);

	return (
		<AppFrame activeView={view} onNavigate={navigate}>
			{unreachable && <HubUnavailable retry={retry} />}
			<div className="application" ref={content} tabIndex={-1} hidden={unreachable}>
				<UnsavedReplies
					drafts={mail.drafts}
					aliases={aliases}
					isGone={(id) => lastPage !== null && isGone(id, lastPage)}
					home={content}
				/>
				{!unreachable && (
					<>
						<LiveUpdatesStatus state={updatesState} retry={updates.retry} />
						{view !== "inbox" && (
							<div className="application__accounts">
								<AccountDirectoryPane
									controller={controller.accountDirectory}
									onSelectAccount={({ account: { id } }) => chooseAccount(id)}
								/>
								<p role="status">
									{account === null ? (
										"No account chosen."
									) : (
										<>
											Chosen account: <bdi>{account.account.alias}</bdi>
										</>
									)}
								</p>
							</div>
						)}
					</>
				)}
				<div className="application__view">
					{/* Without a mounted router the address and the marked view would part. */}
					<ViewProps value={unreachable ? null : viewProps}>
						<RouterProvider router={router} />
					</ViewProps>
				</div>
			</div>
		</AppFrame>
	);
}

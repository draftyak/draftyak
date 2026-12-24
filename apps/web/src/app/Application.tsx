import type { ApiClient } from "@draftyak/client";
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
import { AccountDirectoryPane } from "../inbox/AccountDirectoryPane.tsx";
import type { AccountsRecord } from "../inbox/accounts-controller.ts";
import type { EventSession } from "../platform/event-session.ts";
import type { HubConnection } from "../platform/hub-connection.ts";
import { SettingsView } from "../settings/SettingsView.tsx";
import { AppFrame } from "./AppFrame.tsx";
import type { ApplicationController, ApplicationSnapshot } from "./application-controller.ts";
import { LiveUpdatesStatus } from "./LiveUpdatesStatus.tsx";
import type { AppView } from "./router.tsx";
import "./application.css";

/** What every view gets, and all it gets. */
export interface ApplicationViewProps {
	readonly client: ApiClient;
	readonly controller: ApplicationController;
	/** The account the owner chose, as the directory last showed it. */
	readonly account: AccountsRecord | null;
	/** Reloads a view's own data with every refresh after an event, until the result is called. */
	readonly onRefresh: (refetch: (signal: AbortSignal) => Promise<void>) => () => void;
}

export interface ApplicationProps extends Omit<ApplicationViewProps, "account"> {
	readonly router: { readonly router: AnyRouter; navigate(view: AppView): Promise<void> };
	readonly updates: Pick<EventSession, "getState" | "retry"> & Pick<HubConnection, "subscribe">;
	readonly hub: Pick<HubConnection, "getReach" | "subscribe">;
	readonly retry: () => Promise<void>;
}

function InboxNotReady(): ReactElement {
	return (
		<section aria-label="Inbox">
			<h2>Inbox</h2>
			<p>The inbox isn't available yet.</p>
		</section>
	);
}

function ReviewNotReady(): ReactElement {
	return (
		<section aria-label="Review">
			<h2>Review</h2>
			<p>Reviewing replies isn't available yet.</p>
		</section>
	);
}

const VIEWS: Readonly<Record<AppView, ComponentType<ApplicationViewProps>>> = {
	inbox: InboxNotReady,
	review: ReviewNotReady,
	settings: SettingsView,
};

const ViewProps = createContext<ApplicationViewProps | null>(null);

/** One routed view with the props of the application around it. */
export function ApplicationView({ view }: { readonly view: AppView }): ReactElement | null {
	const props = useContext(ViewProps);
	const View = VIEWS[view];
	return props === null ? null : <View {...props} />;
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

/** The directory's newest record of the chosen account. Another page of it changes nothing. */
function chosenAccount(
	snapshot: ApplicationSnapshot,
	chosen: AccountsRecord | null,
): AccountsRecord | null {
	if (chosen === null || snapshot.status === "closed" || snapshot.accounts.status !== "ready")
		return chosen;
	return (
		snapshot.accounts.accounts.find(({ account }) => account.id === chosen.account.id) ?? chosen
	);
}

export function Application({
	client,
	controller,
	router,
	updates,
	hub,
	retry,
	onRefresh,
}: ApplicationProps): ReactElement {
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const updatesState = useSyncExternalStore(updates.subscribe, updates.getState);
	const unreachable = useSyncExternalStore(hub.subscribe, hub.getReach) === "unreachable";
	const [chosen, setChosen] = useState<AccountsRecord | null>(null);
	const account = chosenAccount(snapshot, chosen);
	const viewProps = useMemo(
		() => ({ client, controller, account, onRefresh }),
		[client, controller, account, onRefresh],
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
		<AppFrame activeView={snapshot.view} onNavigate={router.navigate}>
			{unreachable && <HubUnavailable retry={retry} />}
			<div className="application" ref={content} tabIndex={-1} hidden={unreachable}>
				{!unreachable && (
					<>
						<LiveUpdatesStatus state={updatesState} retry={updates.retry} />
						<div className="application__accounts">
							<AccountDirectoryPane
								controller={controller.accountDirectory}
								onSelectAccount={(record) => setChosen(record)}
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
					</>
				)}
				<div className="application__view">
					{/* Without a mounted router the address and the marked view would part. */}
					<ViewProps value={unreachable ? null : viewProps}>
						<RouterProvider router={router.router} />
					</ViewProps>
				</div>
			</div>
		</AppFrame>
	);
}

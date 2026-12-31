import "./jitless-schemas.ts";
import { createApiClient } from "@draftyak/client";
import { createHashHistory, type RouterHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createReviewReaders } from "../approvals/review-client.ts";
import { createReviewController } from "../approvals/review-controller.ts";
import {
	createSendApprovals,
	type OpenReview,
	type SendApprovals,
} from "../approvals/send-approvals.ts";
import { createDraftController, type UnsavedText } from "../composer/draft-controller.ts";
import { createSendRequests } from "../composer/send-request.ts";
import { createConversationController } from "../conversation/conversation-controller.ts";
import { createConversationsController } from "../inbox/conversations-controller.ts";
import { createEventSession } from "../platform/event-session.ts";
import { createHubConnection } from "../platform/hub-connection.ts";
import type { SpaPlatform } from "../platform/spa-platform.ts";
import {
	Application,
	ApplicationView,
	type ExtraView,
	HostView,
	type MailControllers,
} from "./Application.tsx";
import { createAddressGuard } from "./address-guard.ts";
import {
	type ApplicationController,
	createApplicationController,
} from "./application-controller.ts";
import { createChosenAccount } from "./chosen-account.ts";
import { findConversation } from "./find-conversation.ts";
import { type AppView, addressedView, BROWSER_VIEWS, createAppRouter } from "./router.tsx";

/** What the application offers to the host's own views. */
export interface ExtendedApplication extends Pick<ApplicationController, "ownerSettings"> {
	readonly approvals: SendApprovals;
	/** Opens the inbox with the reply that this draft is. False when that can't be shown. */
	readonly showDraft: (draftId: string) => Promise<boolean>;
}

/** Views that only this host has. They live, refresh and end with the application. */
export interface ApplicationExtension {
	readonly views: readonly ExtraView[];
	/** Opens the host's window that approves a send. A browser has none. */
	readonly openReview?: OpenReview;
	/** Rereads what these views show, with every refresh after an event. */
	refetch(signal: AbortSignal): Promise<void>;
	/** Aborts the views' own requests at once and waits for them. */
	close(): Promise<void>;
}

export interface MountApplicationOptions {
	/** The application owns its platform from here on and closes it. */
	readonly platform: SpaPlatform;
	readonly baseUrl: URL;
	/** Where the shown view is kept: in the page's address unless the host says otherwise. */
	readonly history?: RouterHistory;
	readonly extend?: (application: ExtendedApplication) => ApplicationExtension;
}

export interface MountedApplication {
	/** True once live updates stopped trying to connect. */
	updatesGaveUp(): boolean;
	/** Tries live updates again, as the owner can too. For a host that sees its hub come back. */
	retryUpdates(): void;
	/** Closes every open question and keeps what it asks about. For a host that hides all of this. */
	stay(): void;
	/** What the owner typed and nobody saved yet, for a host that hides all of this. */
	unsavedTexts(): readonly UnsavedText[];
	/** Ends everything once, starts no request afterwards and waits for the open ones. */
	close(): Promise<void>;
}

/** Joins the client, the controllers, the live updates and the views of one page. */
export function mountApplication(
	element: HTMLElement,
	{ platform, baseUrl, history: ownHistory, extend }: MountApplicationOptions,
): MountedApplication {
	const hub = createHubConnection(platform);
	const client = createApiClient({ transport: hub.platform, baseUrl });
	const drafts = createDraftController(client);
	const approvals: SendApprovals = createSendApprovals({
		client,
		openReview: () => extension?.openReview,
		onNews: drafts.retry,
	});
	const mail: MailControllers = Object.freeze({
		conversations: createConversationsController(client),
		conversation: createConversationController(client),
		drafts,
		sends: createSendRequests(client, drafts),
		review: createReviewController({
			client,
			...createReviewReaders({ platform: hub.platform, baseUrl }),
		}),
		approvals,
	});
	const parts = [mail.conversations, mail.conversation, drafts, mail.review];
	// Only the page's address can change on its own, not a history that the host keeps.
	const guard =
		ownHistory === undefined
			? createAddressGuard({
					ask: askForAddress,
					shown: () => ({
						href: history.createHref(history.location.href),
						state: history.location.state,
					}),
				})
			: undefined;
	const history = ownHistory ?? createHashHistory();
	const controller = createApplicationController(
		client,
		addressedView(history.location.href) ?? "inbox",
	);
	const extension = extend?.({ ownerSettings: controller.ownerSettings, approvals, showDraft });
	const extraViews = extension?.views ?? [];
	const chosen = createChosenAccount(controller.accountDirectory);
	const updateObservers = new Set<{ readonly notify: () => void }>();
	const session = createEventSession({
		platform: hub.platform,
		refetch,
		onChange: () => {
			for (const { notify } of [...updateObservers]) notify();
		},
	});
	const router = createAppRouter(
		controller,
		(view) => {
			const host = extraViews.find((each) => each.view === view);
			return host === undefined ? (
				<ApplicationView view={view} />
			) : (
				<HostView component={host.component} />
			);
		},
		history,
		[...BROWSER_VIEWS, ...extraViews.map(({ view }) => view)],
	);
	const stopFollowing = controller.subscribe(() => router.sync(controller.getSnapshot().view));
	chosen.subscribe(leaveFormerAccount);
	drafts.subscribe(hearSends);
	mail.review.subscribe(hearSends);
	const root = createRoot(element);
	const finding = new AbortController();
	let closing: Promise<void> | undefined;

	/** A hidden view can't follow the choice, and it shouldn't go on reading another account. */
	function leaveFormerAccount(): void {
		const accountId = chosen.getSnapshot()?.account.id ?? null;
		const { conversations, conversation, review } = mail;
		if (conversations.getSnapshot().accountId !== accountId) {
			conversations.selectAccount(null);
			conversation.open(null);
			drafts.open(null, null);
		}
		if (review.getSnapshot().accountId !== accountId) review.select(null);
	}

	/** Also while no view shows them, so that the time left of an approved send stays right. */
	function hearSends(): void {
		const draft = drafts.getSnapshot();
		if (draft.status === "ready")
			approvals.hear(draft.waiting === null ? draft.sends : [draft.waiting, ...draft.sends]);
		approvals.hear(mail.review.getSnapshot().items);
	}

	/** Undefined when nothing is in the way. */
	function askToLeave(): Promise<boolean> | undefined {
		return drafts.getSnapshot().mustAsk ? drafts.confirmLeave() : undefined;
	}

	function askForAddress(): Promise<boolean> | undefined {
		if (addressedView(window.location.hash.slice(1)) !== "inbox") return askToLeave();
		drafts.stay();
		return undefined;
	}

	/** Every question here is a dialog, and Escape always gives the answer that changes nothing. */
	function stay(): void {
		drafts.stay();
		for (const question of element.querySelectorAll("dialog[open]"))
			question.dispatchEvent(new Event("cancel", { cancelable: true }));
	}

	async function navigate(view: AppView): Promise<void> {
		const { view: shown } = controller.getSnapshot();
		if (view === shown || ((await askToLeave()) ?? true)) await router.navigate(view);
	}

	async function chooseAccount(accountId: string): Promise<void> {
		const shown = chosen.getSnapshot()?.account.id;
		if (accountId !== shown && ((await askToLeave()) ?? true)) chosen.choose(accountId);
	}

	async function showDraft(draftId: string): Promise<boolean> {
		const conversation = await findConversation(client, draftId, finding.signal).catch(() => null);
		if (conversation === null || closing !== undefined) return false;
		await chooseAccount(conversation.accountId);
		// The directory can have the account on another page, or not any more.
		if (chosen.getSnapshot()?.account.id !== conversation.accountId) return false;
		mail.conversation.open(conversation);
		await navigate("inbox");
		// The button that led here is gone.
		element.querySelector("main")?.focus();
		return true;
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		// The controllers hold only one more request in reserve, so the page's own load ends first.
		await ownLoad;
		signal.throwIfAborted();
		const [main, extra, ...mails] = await Promise.allSettled([
			controller.refetch(signal),
			extension?.refetch(signal),
			...parts.map((part) => part.refetch(signal)),
		]);
		// A part without data says so itself: an older hub may not know its call at all.
		const outdated = parts.some(
			(part, index) => mails[index]?.status === "rejected" && part.getSnapshot().status === "ready",
		);
		if ([main, extra].some(({ status }) => status === "rejected") || outdated)
			throw new Error("Application refresh unavailable");
	}

	function retry(): Promise<void> {
		session.retry();
		// Each part keeps its own failure; the page only needs to know that the attempt is over.
		ownLoad = ownLoad.then(() => controller.refetch(new AbortController().signal)).catch(() => {});
		return ownLoad;
	}

	function subscribe(notify: () => void): () => void {
		const observer = { notify };
		updateObservers.add(observer);
		return () => {
			updateObservers.delete(observer);
		};
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		const closed = Promise.withResolvers<void>();
		closing = closed.promise;
		stopFollowing();
		finding.abort();
		guard?.close();
		chosen.close();
		router.close();
		root.unmount();
		// The platform comes last, so that it still sees the others abort their work.
		void Promise.allSettled([
			session.close(),
			controller.close(),
			extension?.close(),
			...parts.map((part) => part.close()),
			mail.sends.close(),
			approvals.close(),
			hub.close(),
		]).then((ended) => {
			if (ended.every(({ status }) => status === "fulfilled")) closed.resolve();
			else closed.reject(new Error("Application cleanup failed"));
		});
		return closing;
	}

	root.render(
		<StrictMode>
			<Application
				controller={controller}
				mail={mail}
				chosen={chosen}
				chooseAccount={chooseAccount}
				router={router.router}
				navigate={navigate}
				updates={{ getState: session.getState, retry: session.retry, subscribe }}
				hub={hub}
				retry={retry}
				extraViews={extraViews}
			/>
		</StrictMode>,
	);
	let ownLoad = controller.start();
	session.start();
	return Object.freeze({
		updatesGaveUp: () => session.getState().connection.status === "unavailable",
		retryUpdates: session.retry,
		stay,
		unsavedTexts: drafts.unsavedTexts,
		close,
	});
}

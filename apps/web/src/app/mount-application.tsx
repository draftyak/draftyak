import "./jitless-schemas.ts";
import { createApiClient } from "@draftyak/client";
import { createHashHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createReviewReaders } from "../approvals/review-client.ts";
import { createReviewController } from "../approvals/review-controller.ts";
import { createDraftController } from "../composer/draft-controller.ts";
import { createSendRequests } from "../composer/send-request.ts";
import { createConversationController } from "../conversation/conversation-controller.ts";
import { createConversationsController } from "../inbox/conversations-controller.ts";
import { createMailSearchController } from "../inbox/mail-search-controller.ts";
import { createEventSession } from "../platform/event-session.ts";
import { createHubConnection } from "../platform/hub-connection.ts";
import type { SpaPlatform } from "../platform/spa-platform.ts";
import { Application, ApplicationView, type MailControllers } from "./Application.tsx";
import { createAddressGuard } from "./address-guard.ts";
import { createApplicationController } from "./application-controller.ts";
import { createChosenAccount } from "./chosen-account.ts";
import { type AppView, addressedView, createAppRouter } from "./router.tsx";

export interface MountApplicationOptions {
	/** The application owns its platform from here on and closes it. */
	readonly platform: SpaPlatform;
	readonly baseUrl: URL;
}

export interface MountedApplication {
	/** Ends everything once, starts no request afterwards and waits for the open ones. */
	close(): Promise<void>;
}

/** Joins the client, the controllers, the live updates and the views of one page. */
export function mountApplication(
	element: HTMLElement,
	{ platform, baseUrl }: MountApplicationOptions,
): MountedApplication {
	const hub = createHubConnection(platform);
	const client = createApiClient({ transport: hub.platform, baseUrl });
	const drafts = createDraftController(client);
	const mail: MailControllers = Object.freeze({
		conversations: createConversationsController(client),
		conversation: createConversationController(client),
		search: createMailSearchController(client),
		drafts,
		sends: createSendRequests(client, drafts),
		review: createReviewController({
			client,
			...createReviewReaders({ platform: hub.platform, baseUrl }),
		}),
	});
	const parts = [mail.conversations, mail.conversation, mail.search, drafts, mail.review];
	const guard = createAddressGuard({
		ask: askForAddress,
		shown: () => ({
			href: history.createHref(history.location.href),
			state: history.location.state,
		}),
	});
	const history = createHashHistory();
	const controller = createApplicationController(
		client,
		addressedView(history.location.href) ?? "inbox",
	);
	const chosen = createChosenAccount(controller.accountDirectory);
	const updateObservers = new Set<{ readonly notify: () => void }>();
	const session = createEventSession({
		platform: hub.platform,
		refetch,
		onChange: () => {
			for (const { notify } of [...updateObservers]) notify();
		},
	});
	const router = createAppRouter(controller, (view) => <ApplicationView view={view} />, history);
	const stopFollowing = controller.subscribe(() => router.sync(controller.getSnapshot().view));
	chosen.subscribe(leaveFormerAccount);
	const root = createRoot(element);
	let closing: Promise<void> | undefined;

	/** A hidden view can't follow the choice, and it shouldn't go on reading another account. */
	function leaveFormerAccount(): void {
		const accountId = chosen.getSnapshot()?.account.id ?? null;
		const { conversations, conversation, search, review } = mail;
		if (conversations.getSnapshot().accountId !== accountId) {
			conversations.selectAccount(null);
			conversation.open(null);
			drafts.open(null, null);
		}
		if (search.getSnapshot().accountId !== accountId) search.selectAccount(null);
		if (review.getSnapshot().accountId !== accountId) review.select(null);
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

	async function navigate(view: AppView): Promise<void> {
		const { view: shown } = controller.getSnapshot();
		if (view === shown || ((await askToLeave()) ?? true)) await router.navigate(view);
	}

	async function chooseAccount(accountId: string): Promise<void> {
		const shown = chosen.getSnapshot()?.account.id;
		if (accountId !== shown && ((await askToLeave()) ?? true)) chosen.choose(accountId);
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		// The controllers hold only one more request in reserve, so the page's own load ends first.
		await ownLoad;
		signal.throwIfAborted();
		const [main, ...mails] = await Promise.allSettled([
			controller.refetch(signal),
			...parts.map((part) => part.refetch(signal)),
		]);
		// A part without data says so itself: an older hub may not know its call at all.
		const outdated = parts.some(
			(part, index) => mails[index]?.status === "rejected" && part.getSnapshot().status === "ready",
		);
		if (main.status === "rejected" || outdated) throw new Error("Application refresh unavailable");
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
		guard.close();
		chosen.close();
		router.close();
		root.unmount();
		// The platform comes last, so that it still sees the others abort their work.
		void Promise.allSettled([
			session.close(),
			controller.close(),
			...parts.map((part) => part.close()),
			mail.sends.close(),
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
			/>
		</StrictMode>,
	);
	let ownLoad = controller.start();
	session.start();
	return Object.freeze({ close });
}

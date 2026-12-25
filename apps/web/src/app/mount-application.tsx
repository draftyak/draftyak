import "./jitless-schemas.ts";
import { createApiClient, createDraftRunsClient } from "@draftyak/client";
import { createHashHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createReviewReaders } from "../approvals/review-client.ts";
import { createReviewController } from "../approvals/review-controller.ts";
import { createDraftController } from "../composer/draft-controller.ts";
import { createConversationController } from "../conversation/conversation-controller.ts";
import type { DesktopPlatform } from "../desktop/desktop-platform.ts";
import { createSuggestions } from "../features/ai-drafting/suggestions.ts";
import {
	AI_CREDENTIAL_OPERATIONS,
	type AiModuleHost,
	type AiModuleLoader,
	startAiModule,
} from "../features/ai-module.ts";
import { openAddProvider } from "../features/ai-routing/add-provider.ts";
import type { ProviderCalls } from "../features/ai-routing/provider-port.ts";
import { createProvidersController } from "../features/ai-routing/providers-controller.ts";
import { createConversationsController } from "../inbox/conversations-controller.ts";
import { createEventSession } from "../platform/event-session.ts";
import { createHubConnection } from "../platform/hub-connection.ts";
import { instanceStateReader } from "../platform/instance-state.ts";
import type { SpaPlatform } from "../platform/spa-platform.ts";
import { Application, ApplicationView, type MailControllers } from "./Application.tsx";
import { createAddressGuard } from "./address-guard.ts";
import { createApplicationController } from "./application-controller.ts";
import { createChosenAccount } from "./chosen-account.ts";
import { type AppView, addressedView, createAppRouter } from "./router.tsx";

export interface MountApplicationOptions {
	/**
	 * The application owns its platform from here on and closes it. Only through the desktop app's can
	 * anything be approved from this page.
	 */
	readonly platform: SpaPlatform | DesktopPlatform;
	readonly baseUrl: URL;
	/** Imports the optional module. The application neither waits for it nor needs it. */
	readonly load?: AiModuleLoader;
	/** The hub's calls about AI providers that the host has besides the client's. */
	readonly providerCalls?: Partial<Omit<ProviderCalls, "openReview">>;
}

export interface MountedApplication {
	/** Ends everything once, starts no request afterwards and waits for the open ones. */
	close(): Promise<void>;
}

/** What the module may use of the desktop app. A browser's platform has neither part. */
function desktopParts(
	platform: MountApplicationOptions["platform"],
	signal: AbortSignal,
): Pick<AiModuleHost, "approvals" | "openLink"> {
	if (!("openReview" in platform)) return { approvals: null, openLink: null };
	return {
		approvals: {
			async adminOpen(kind, ids) {
				// The desktop app opens more reviews than these, and no other is the module's to ask for.
				if (!AI_CREDENTIAL_OPERATIONS.includes(kind)) throw new Error("Operation refused");
				return platform.openReview({ kind, ids }, signal);
			},
		},
		openLink: (page) => platform.openPage(page, signal),
	};
}

/** Joins the client, the controllers, the live updates and the views of one page. */
export function mountApplication(
	element: HTMLElement,
	{ platform, baseUrl, load, providerCalls }: MountApplicationOptions,
): MountedApplication {
	const hub = createHubConnection(platform);
	const client = createApiClient({ transport: hub.platform, baseUrl });
	const drafts = createDraftController(client);
	const runs = createDraftRunsClient({ transport: hub.platform, baseUrl });
	const mail: MailControllers = Object.freeze({
		conversations: createConversationsController(client),
		conversation: createConversationController(client),
		drafts,
		suggestions: createSuggestions(runs, drafts),
		review: createReviewController({
			client,
			...createReviewReaders({ platform: hub.platform, baseUrl }),
		}),
	});
	const providers = createProvidersController({
		...client,
		...providerCalls,
		...("openReview" in platform && {
			openReview: (review, signal) => platform.openReview(review, signal),
		}),
	});
	const parts = [mail.conversations, mail.conversation, drafts, mail.review, providers];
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
	const ended = new AbortController();
	const stopModule =
		load &&
		startAiModule(load, {
			readState: instanceStateReader(hub.platform, baseUrl),
			openAddProvider,
			...desktopParts(platform, ended.signal),
		});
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
		stopModule?.();
		ended.abort();
		// The platform comes last, so that it still sees the others abort their work.
		void Promise.allSettled([
			session.close(),
			controller.close(),
			mail.suggestions.close(),
			...parts.map((part) => part.close()),
			hub.close(),
		]).then((outcomes) => {
			if (outcomes.every(({ status }) => status === "fulfilled")) closed.resolve();
			else closed.reject(new Error("Application cleanup failed"));
		});
		return closing;
	}

	root.render(
		<StrictMode>
			<Application
				controller={controller}
				providers={providers}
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

import "./jitless-schemas.ts";
import { createApiClient } from "@draftyak/client";
import { createHashHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { DesktopPlatform } from "../desktop/desktop-platform.ts";
import {
	AI_CREDENTIAL_OPERATIONS,
	type AiModuleHost,
	type AiModuleLoader,
	startAiModule,
} from "../features/ai-module.ts";
import { openAddProvider } from "../features/ai-routing/add-provider.ts";
import { createEventSession } from "../platform/event-session.ts";
import { createHubConnection } from "../platform/hub-connection.ts";
import { instanceStateReader } from "../platform/instance-state.ts";
import type { SpaPlatform } from "../platform/spa-platform.ts";
import { Application, ApplicationView } from "./Application.tsx";
import { createApplicationController } from "./application-controller.ts";
import { addressedView, createAppRouter } from "./router.tsx";

export interface MountApplicationOptions {
	/**
	 * The application owns its platform from here on and closes it. Only through the desktop app's can
	 * anything be approved from this page.
	 */
	readonly platform: SpaPlatform | DesktopPlatform;
	readonly baseUrl: URL;
	/** Imports the optional module. The application neither waits for it nor needs it. */
	readonly load?: AiModuleLoader;
}

export interface MountedApplication {
	/** Ends everything once, starts no request afterwards and waits for the open ones. */
	close(): Promise<void>;
}

type Refetch = (signal: AbortSignal) => Promise<void>;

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
	{ platform, baseUrl, load }: MountApplicationOptions,
): MountedApplication {
	const hub = createHubConnection(platform);
	const client = createApiClient({ transport: hub.platform, baseUrl });
	const history = createHashHistory();
	const controller = createApplicationController(client, addressedView(history) ?? "inbox");
	const viewRefetches = new Set<{ readonly refetch: Refetch }>();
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

	async function refetch(signal: AbortSignal): Promise<void> {
		// The controllers hold only one more request in reserve, so the page's own load ends first.
		await ownLoad;
		signal.throwIfAborted();
		const outcomes = await Promise.allSettled([
			controller.refetch(signal),
			...[...viewRefetches].map(async (view) => view.refetch(signal)),
		]);
		if (outcomes.some(({ status }) => status === "rejected"))
			throw new Error("Application refresh unavailable");
	}

	function retry(): Promise<void> {
		session.retry();
		// Each part keeps its own failure; the page only needs to know that the attempt is over.
		ownLoad = ownLoad.then(() => controller.refetch(new AbortController().signal)).catch(() => {});
		return ownLoad;
	}

	function onRefresh(refetch: Refetch): () => void {
		const view = { refetch };
		viewRefetches.add(view);
		return () => {
			viewRefetches.delete(view);
		};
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
		router.close();
		root.unmount();
		stopModule?.();
		ended.abort();
		// The first two abort their work at once, so the platform still sees every abort.
		void Promise.allSettled([session.close(), controller.close(), hub.close()]).then((outcomes) => {
			if (outcomes.every(({ status }) => status === "fulfilled")) closed.resolve();
			else closed.reject(new Error("Application cleanup failed"));
		});
		return closing;
	}

	root.render(
		<StrictMode>
			<Application
				client={client}
				controller={controller}
				router={router}
				updates={{ getState: session.getState, retry: session.retry, subscribe }}
				hub={hub}
				retry={retry}
				onRefresh={onRefresh}
			/>
		</StrictMode>,
	);
	let ownLoad = controller.start();
	session.start();
	return Object.freeze({ close });
}

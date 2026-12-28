import { createMemoryHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { type MountedApplication, mountApplication } from "../app/mount-application.tsx";
import { createSnapshotStore } from "../platform/snapshot-store.ts";
import type { DesktopBridge, DesktopShell, ShellMode } from "./desktop-bridge.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
} from "./desktop-platform.ts";
import { createDesktopViews } from "./desktop-views.tsx";
import { type HubTrouble, leaseBridge } from "./leased-bridge.ts";
import { ChooseScreen, PageScreens } from "./PageScreens.tsx";
import { createPageController, type PageController } from "./page-controller.ts";
import { type PageScreen, screenOf } from "./page-state.ts";
import { createUnavailableBridge } from "./unavailable-bridge.ts";

export interface DesktopPageOptions {
	/** The native app's own side; null in a browser, which has none. */
	readonly shell: DesktopShell | null;
	/** The way to the hub, if there is one. The page owns it from here on and closes it once. */
	readonly bridge: DesktopBridge | null;
}

export interface DesktopPage {
	/** Ends everything once, starts nothing afterwards and waits for the open requests. */
	close(): Promise<void>;
}

interface OpenApplication {
	readonly mode: ShellMode;
	readonly element: HTMLElement;
	readonly application: MountedApplication;
	readonly stopAsking: () => void;
}

const ASK_LOST_HUB_MS = 30_000;

/** The desktop app's page: the screens up to a confirmed computer, then the application. */
export function createDesktopPage(
	root: HTMLElement,
	{ shell, bridge: given }: DesktopPageOptions,
): DesktopPage {
	const bridge = given ?? createUnavailableBridge();
	const trouble = createSnapshotStore<HubTrouble>(null);
	const document = root.ownerDocument;
	const screens = root.appendChild(document.createElement("div"));
	const view = createRoot(screens);
	const ending = new Set<Promise<void>>();
	let open: OpenApplication | undefined;
	let shown: PageScreen = "reading";
	let stopFollowing = (): void => {};
	let closing: Promise<void> | undefined;

	/** Asks a hub that got lost until it answers, so that nobody has to press anything then. */
	function askWhileLost(platform: DesktopPlatform, application: MountedApplication): () => void {
		let asking = false;
		const timer = setInterval(() => {
			if (asking || (trouble.getSnapshot() === null && !application.updatesGaveUp())) return;
			asking = true;
			void platform
				.status(new AbortController().signal)
				.then(application.retryUpdates, () => {})
				.finally(() => {
					asking = false;
				});
		}, ASK_LOST_HUB_MS);
		return () => clearInterval(timer);
	}

	function enter(mode: ShellMode, askAgain: () => void): void {
		const element = root.appendChild(document.createElement("div"));
		const platform = createDesktopPlatform(leaseBridge(bridge, askAgain, trouble));
		// Drawn at once, so that the focus has somewhere to go.
		const application = flushSync(() =>
			mountApplication(element, {
				platform,
				baseUrl: new URL(DESKTOP_API_ORIGIN),
				history: createMemoryHistory(),
				extend: (parts) => createDesktopViews(platform, parts),
			}),
		);
		open = { mode, element, application, stopAsking: askWhileLost(platform, application) };
	}

	function leave(): void {
		if (open === undefined) return;
		const { application, element, stopAsking } = open;
		open = undefined;
		stopAsking();
		trouble.publish(null);
		const ended = application.close();
		ending.add(ended);
		ended.then(
			() => ending.delete(ended),
			() => {},
		);
		element.remove();
	}

	function follow(controller: PageController): void {
		const page = controller.getSnapshot();
		const before = shown;
		shown = screenOf(page);
		const mode = shown === "application" ? page.shell?.mode : undefined;
		if (mode === open?.mode) return;
		leave();
		if (mode == null) return;
		enter(mode, controller.refresh);
		// A page that opens with its inbox takes the focus from nobody.
		if (before !== "reading") open?.element.querySelector("main")?.focus();
	}

	if (shell === null) {
		view.render(
			<StrictMode>
				<ChooseScreen shell={null} />
			</StrictMode>,
		);
	}
	const controller = shell === null ? undefined : createPageController(shell);
	if (controller !== undefined) {
		view.render(
			<StrictMode>
				<PageScreens controller={controller} trouble={trouble} />
			</StrictMode>,
		);
		stopFollowing = controller.subscribe(() => follow(controller));
	}

	return Object.freeze({
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			const closed = Promise.withResolvers<void>();
			closing = closed.promise;
			stopFollowing();
			controller?.close();
			leave();
			view.unmount();
			screens.remove();
			void Promise.allSettled([...ending])
				.then(async (ended) => {
					await bridge.close();
					if (ended.some(({ status }) => status === "rejected")) throw new Error();
				})
				.then(closed.resolve, () => closed.reject(new Error("Desktop page cleanup failed")));
			return closing;
		},
	});
}

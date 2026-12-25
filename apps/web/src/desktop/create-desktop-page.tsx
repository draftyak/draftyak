import { createMemoryHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { type MountedApplication, mountApplication } from "../app/mount-application.tsx";
import type { DesktopBridge, DesktopShell, ShellMode } from "./desktop-bridge.ts";
import { createDesktopPlatform, DESKTOP_API_ORIGIN } from "./desktop-platform.ts";
import { createDesktopViews } from "./desktop-views.tsx";
import { ChooseScreen, PageScreens } from "./PageScreens.tsx";
import { createPageController, type PageController } from "./page-controller.ts";
import { type PageScreen, screenOf } from "./page-state.ts";

export interface DesktopPageOptions {
	/** The native app's own side; null in a browser, which has none. */
	readonly shell: DesktopShell | null;
	/** The way to the hub. The page owns it from here on and closes it once. */
	readonly bridge: DesktopBridge;
}

export interface DesktopPage {
	/** Ends everything once, starts nothing afterwards and waits for the open requests. */
	close(): Promise<void>;
}

interface OpenApplication {
	readonly mode: ShellMode;
	readonly element: HTMLElement;
	readonly application: MountedApplication;
}

/**
 * One application's use of the bridge. The bridge outlives it, and a call that fails is a reason to
 * ask the native app whether the hub is still there.
 */
function leaseBridge(bridge: DesktopBridge, askAgain: () => void): DesktopBridge {
	return Object.freeze({
		async request(...[call, signal]: Parameters<DesktopBridge["request"]>) {
			try {
				return await bridge.request(call, signal);
			} catch (error) {
				if (!signal.aborted) askAgain();
				throw error;
			}
		},
		async subscribe(...[after, signal, receive]: Parameters<DesktopBridge["subscribe"]>) {
			try {
				await bridge.subscribe(after, signal, receive);
			} finally {
				if (!signal.aborted) askAgain();
			}
		},
		openReview: (...[review, signal]: Parameters<DesktopBridge["openReview"]>) =>
			bridge.openReview(review, signal),
		async close(): Promise<void> {},
	});
}

/** The desktop app's page: the screens up to a confirmed computer, then the application. */
export function createDesktopPage(
	root: HTMLElement,
	{ shell, bridge }: DesktopPageOptions,
): DesktopPage {
	const document = root.ownerDocument;
	const screens = root.appendChild(document.createElement("div"));
	const view = createRoot(screens);
	const ending = new Set<Promise<void>>();
	let open: OpenApplication | undefined;
	let shown: PageScreen = "reading";
	let stopFollowing = (): void => {};
	let closing: Promise<void> | undefined;

	function enter(mode: ShellMode, askAgain: () => void): void {
		const element = root.appendChild(document.createElement("div"));
		const platform = createDesktopPlatform(leaseBridge(bridge, askAgain));
		// Drawn at once, so that the focus has somewhere to go.
		const application = flushSync(() =>
			mountApplication(element, {
				platform,
				baseUrl: new URL(DESKTOP_API_ORIGIN),
				history: createMemoryHistory(),
				extend: (parts) => createDesktopViews(platform, parts),
			}),
		);
		open = { mode, element, application };
	}

	function leave(): void {
		if (open === undefined) return;
		const { application, element } = open;
		open = undefined;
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
				<PageScreens controller={controller} />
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

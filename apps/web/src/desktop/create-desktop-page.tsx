import { createMemoryHistory } from "@tanstack/react-router";
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { type MountedApplication, mountApplication } from "../app/mount-application.tsx";
import type { UnsavedText } from "../composer/draft-controller.ts";
import { createSnapshotStore } from "../platform/snapshot-store.ts";
import type { BackupPort } from "../recovery/backup-port.ts";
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
	/** The native app's backups, if it makes any. */
	readonly backup?: BackupPort | null;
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
	/** Had the focus when the application was hidden. */
	focused: HTMLElement | null;
}

const ASK_LOST_HUB_MS = 30_000;
const NO_TEXTS: readonly UnsavedText[] = [];

/** The desktop app's page: the screens up to a confirmed computer, then the application. */
export function createDesktopPage(
	root: HTMLElement,
	{ shell, bridge: given, backup = null }: DesktopPageOptions,
): DesktopPage {
	const bridge = given ?? createUnavailableBridge();
	const trouble = createSnapshotStore<HubTrouble>(null);
	/** What the hidden application holds and no hub has. */
	const unsaved = createSnapshotStore(NO_TEXTS);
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

	function enter(mode: ShellMode, askAgain: () => void): OpenApplication {
		const element = root.appendChild(document.createElement("div"));
		const platform = createDesktopPlatform(leaseBridge(bridge, askAgain, trouble));
		// Drawn at once, so that the focus has somewhere to go.
		const application = flushSync(() =>
			mountApplication(element, {
				platform,
				baseUrl: new URL(DESKTOP_API_ORIGIN),
				history: createMemoryHistory(),
				extend: (parts) => createDesktopViews(platform, parts, backup),
			}),
		);
		const stopAsking = askWhileLost(platform, application);
		return { mode, element, application, stopAsking, focused: null };
	}

	/** Another screen takes its place while its hub starts again. What was typed in it stays. */
	function hide(): void {
		if (open === undefined || open.element.hidden) return;
		const { element, application } = open;
		// An open question would keep the owner from using that screen.
		flushSync(application.stay);
		const { activeElement } = document;
		open.focused =
			activeElement instanceof HTMLElement && element.contains(activeElement)
				? activeElement
				: null;
		element.hidden = true;
	}

	function show({ element, application }: OpenApplication): void {
		element.hidden = false;
		trouble.publish(null);
		application.retryUpdates();
	}

	/** Puts the focus back to where it was, or on the application as a whole. */
	function takeFocus({ element, focused }: OpenApplication): void {
		focused?.focus();
		if (!element.contains(document.activeElement)) element.querySelector("main")?.focus();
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
		const mode = page.shell?.device === "confirmed" ? page.shell.mode : null;
		if (mode !== open?.mode) leave();
		if (mode === null || shown !== "application") {
			hide();
			unsaved.publish(open?.application.unsavedTexts() ?? NO_TEXTS);
			return;
		}
		unsaved.publish(NO_TEXTS);
		if (open === undefined) open = enter(mode, controller.refresh);
		else if (open.element.hidden) show(open);
		else return;
		// A page that opens with its inbox takes the focus from nobody.
		if (before !== "reading") takeFocus(open);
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
				<PageScreens controller={controller} trouble={trouble} unsaved={unsaved} />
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

import type { DesktopBridge } from "./desktop-bridge.ts";

/** Stands in while nothing carries the hub's answers to this page: every call says just that. */
export function createUnavailableBridge(): DesktopBridge {
	const refuse = async (): Promise<never> => {
		throw new Error("HUB_UNAVAILABLE");
	};
	return Object.freeze({
		request: refuse,
		subscribe: refuse,
		openReview: refuse,
		async close(): Promise<void> {},
	});
}

/** The page's way to the hub through the native app, which carries none of the hub's answers yet. */
export function nativeBridge(): DesktopBridge | null {
	return null;
}

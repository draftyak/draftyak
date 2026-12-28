import type { SnapshotStore } from "../platform/snapshot-store.ts";
import { nativeCode, wayToHub } from "./call-failures.ts";
import type { DesktopBridge } from "./desktop-bridge.ts";

/** Set while the open application's questions don't reach the hub, with the native app's code. */
export type HubTrouble = { readonly code: string | null } | null;

/**
 * One application's use of the bridge. The bridge outlives it, and a call that fails is a reason to
 * ask the native app whether the hub is still there.
 */
export function leaseBridge(
	bridge: DesktopBridge,
	askAgain: () => void,
	trouble: Pick<SnapshotStore<HubTrouble>, "getSnapshot" | "publish">,
): DesktopBridge {
	let calls = 0;
	let answered = 0;
	/** An answer outweighs the failure of every call that began before it. */
	function follow(): { readonly arrived: () => void; readonly failed: (error: unknown) => void } {
		const call = ++calls;
		function arrived(): void {
			answered = Math.max(answered, call);
			if (trouble.getSnapshot() !== null) trouble.publish(null);
		}
		return {
			arrived,
			failed(error: unknown): void {
				const code = nativeCode(error);
				const way = wayToHub(code);
				if (way === "open") arrived();
				else if (way === "lost" && call > answered) trouble.publish(Object.freeze({ code }));
			},
		};
	}
	return Object.freeze({
		async request(...[call, signal]: Parameters<DesktopBridge["request"]>) {
			const { arrived, failed } = follow();
			try {
				const reply = await bridge.request(call, signal);
				if (!signal.aborted) arrived();
				return reply;
			} catch (error) {
				if (!signal.aborted) {
					failed(error);
					askAgain();
				}
				throw error;
			}
		},
		async subscribe(...[after, signal, receive]: Parameters<DesktopBridge["subscribe"]>) {
			const { arrived, failed } = follow();
			let open = false;
			try {
				await bridge.subscribe(after, signal, (frame) => {
					if (!open && !signal.aborted) arrived();
					open = true;
					receive(frame);
				});
			} catch (error) {
				// A stream that was open only ended, and the application connects it again.
				if (!open && !signal.aborted) failed(error);
				throw error;
			} finally {
				if (!signal.aborted) askAgain();
			}
		},
		openReview: (...[review, signal]: Parameters<DesktopBridge["openReview"]>) =>
			bridge.openReview(review, signal),
		async close(): Promise<void> {},
	});
}

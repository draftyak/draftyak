import type { ApiClient } from "@draftyak/client";
import { createPresentationStore } from "./presentation-store.ts";

export type SchedulingNoticePort = Pick<
	ApiClient,
	"getSchedulingNotice" | "acknowledgeSchedulingNotice"
>;

export type SchedulingNoticeSnapshot =
	| { readonly status: "loading" }
	| { readonly status: "unavailable" }
	| { readonly status: "unread"; readonly saving: boolean; readonly failed: boolean }
	| { readonly status: "acknowledged" };

export interface SchedulingNoticeController {
	getSnapshot(): SchedulingNoticeSnapshot;
	subscribe(notify: () => void): () => void;
	load(): Promise<void>;
	/** Records that the owner read the notice. It approves nothing. */
	acknowledge(): Promise<void>;
	close(): Promise<void>;
}

const LOADING: SchedulingNoticeSnapshot = Object.freeze({ status: "loading" });
const UNAVAILABLE: SchedulingNoticeSnapshot = Object.freeze({ status: "unavailable" });
const ACKNOWLEDGED: SchedulingNoticeSnapshot = Object.freeze({ status: "acknowledged" });
const unread = (saving: boolean, failed: boolean): SchedulingNoticeSnapshot =>
	Object.freeze({ status: "unread", saving, failed });

/** The hub stores the acknowledgement, so the owner is asked once and not once per window. */
export function createSchedulingNoticeController(
	client: SchedulingNoticePort,
): SchedulingNoticeController {
	const { getSchedulingNotice, acknowledgeSchedulingNotice } = client;
	const store = createPresentationStore(LOADING);
	let busy = false;

	function request(
		call: SchedulingNoticePort["getSchedulingNotice"],
		started: SchedulingNoticeSnapshot,
		failed: SchedulingNoticeSnapshot,
	): Promise<void> {
		if (busy) return Promise.resolve();
		busy = true;
		store.publish(started);
		return store.track(async (signal) => {
			let next = failed;
			try {
				const notice = await Reflect.apply(call, client, [{ signal }]);
				next = typeof notice.acknowledgedAt === "number" ? ACKNOWLEDGED : unread(false, false);
			} catch {
				// The fixed failure offers a retry; the raw error is never shown.
			}
			busy = false;
			store.publish(next);
		});
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		load: () => request(getSchedulingNotice, LOADING, UNAVAILABLE),
		acknowledge: () =>
			store.getSnapshot().status === "unread"
				? request(acknowledgeSchedulingNotice, unread(true, false), unread(false, true))
				: Promise.resolve(),
		close: store.close,
	});
}

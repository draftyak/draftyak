import type { SpaPlatform } from "./spa-platform.ts";

/** Whether the hub ever answered this application. */
export type HubReach = "unknown" | "unreachable" | "reached";

export interface HubConnection {
	/** The owned platform; it refuses every call after close. */
	readonly platform: Pick<SpaPlatform, "fetch" | "events">;
	getReach(): HubReach;
	subscribe(notify: () => void): () => void;
	close(): Promise<void>;
}

/** Owns one platform for one application: it notes the first answer and ends the platform once. */
export function createHubConnection(platform: SpaPlatform): HubConnection {
	const subscriptions = new Set<{ readonly notify: () => void }>();
	const open = new Set<Promise<void>>();
	let reach: HubReach = "unknown";
	let closing: Promise<void> | undefined;

	function note(next: HubReach): void {
		// After one answer each part of the page shows its own state, so nothing on it is replaced.
		if (closing !== undefined || reach === "reached" || reach === next) return;
		reach = next;
		for (const { notify } of [...subscriptions]) notify();
	}

	async function owned<T>(work: () => Promise<T>): Promise<T> {
		if (closing !== undefined) throw new Error("HUB_UNAVAILABLE");
		const settled = Promise.withResolvers<void>();
		open.add(settled.promise);
		try {
			return await work();
		} finally {
			open.delete(settled.promise);
			settled.resolve();
		}
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		const closed = Promise.withResolvers<void>();
		closing = closed.promise;
		subscriptions.clear();
		void Promise.allSettled([(async () => platform.close())(), ...open]).then(([ended]) => {
			if (ended.status === "fulfilled") closed.resolve();
			else closed.reject(new Error("Hub connection cleanup failed"));
		});
		return closing;
	}

	return Object.freeze({
		platform: Object.freeze({
			fetch: (request: Request) =>
				owned(async () => {
					try {
						const response = await platform.fetch(request);
						note("reached");
						return response;
					} catch (error) {
						if (!request.signal.aborted) note("unreachable");
						throw error;
					}
				}),
			events: (...[request, signal, receive]: Parameters<SpaPlatform["events"]>) =>
				owned(() =>
					platform.events(request, signal, (frame) => {
						note("reached");
						receive(frame);
					}),
				),
		}),
		getReach: () => reach,
		subscribe(notify: () => void): () => void {
			const subscription = { notify };
			subscriptions.add(subscription);
			return () => {
				subscriptions.delete(subscription);
			};
		},
		close,
	});
}

export interface SnapshotStore<Snapshot> {
	readonly getSnapshot: () => Snapshot;
	readonly subscribe: (listener: () => void) => () => void;
	readonly publish: (next: Snapshot) => void;
	/** Publishes the last snapshot and lets every subscriber go. */
	readonly end: (last: Snapshot) => void;
}

export function createSnapshotStore<Snapshot>(initial: Snapshot): SnapshotStore<Snapshot> {
	const subscriptions = new Set<{ readonly listener: () => void }>();
	let snapshot = initial;
	let ended = false;

	function notify(next: Snapshot): void {
		snapshot = next;
		for (const subscription of [...subscriptions]) {
			if (snapshot !== next) break;
			if (!subscriptions.has(subscription)) continue;
			try {
				void Promise.resolve(subscription.listener()).catch(() => {});
			} catch {
				// A subscriber can't stop the controller that owns this store.
			}
		}
	}

	return Object.freeze({
		getSnapshot: () => snapshot,
		subscribe(listener: () => void): () => void {
			if (ended) return () => {};
			const subscription = { listener };
			subscriptions.add(subscription);
			return () => {
				subscriptions.delete(subscription);
			};
		},
		publish(next: Snapshot): void {
			if (!ended) notify(next);
		},
		end(last: Snapshot): void {
			if (ended) return;
			ended = true;
			notify(last);
			subscriptions.clear();
		},
	});
}

/** Freezes parsed plain data with everything in it. */
export function deepFreeze<Value>(value: Value): Value {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

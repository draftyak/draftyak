export interface PresentationStore<Snapshot> {
	getSnapshot(): Snapshot;
	subscribe(notify: () => void): () => void;
	publish(next: Snapshot): void;
	isClosed(): boolean;
	/** Resolves once the work has settled. close() aborts it and waits for it. */
	track(work: (signal: AbortSignal) => Promise<void>): Promise<void>;
	close(): Promise<void>;
}

/** The latest snapshot of one controller, its observers and the requests it still owns. */
export function createPresentationStore<Snapshot>(initial: Snapshot): PresentationStore<Snapshot> {
	const lifetime = new AbortController();
	const observers = new Set<{ readonly notify: () => void }>();
	const pending = new Set<Promise<void>>();
	let snapshot = initial;
	let closing: Promise<void> | undefined;

	function publish(next: Snapshot): void {
		if (lifetime.signal.aborted) return;
		snapshot = next;
		for (const observer of [...observers]) {
			if (snapshot !== next) break;
			try {
				observer.notify();
			} catch {
				// An observer can't break the operation that publishes.
			}
		}
	}

	function track(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (lifetime.signal.aborted) return Promise.resolve();
		const settled: Promise<void> = Promise.resolve()
			.then(() => work(lifetime.signal))
			.catch(() => {})
			.finally(() => {
				pending.delete(settled);
			});
		pending.add(settled);
		return settled;
	}

	function close(): Promise<void> {
		closing ??= Promise.all(pending).then(() => {});
		observers.clear();
		lifetime.abort();
		return closing;
	}

	return Object.freeze({
		getSnapshot: () => snapshot,
		subscribe(notify: () => void): () => void {
			const observer = { notify };
			if (!lifetime.signal.aborted) observers.add(observer);
			return () => {
				observers.delete(observer);
			};
		},
		publish,
		isClosed: () => lifetime.signal.aborted,
		track,
		close,
	});
}

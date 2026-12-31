/**
 * The progress of one running ai_draft_generate call, as spec/host-channel-v1.md counts it. A report
 * the hub accepted counts for the call and for each of its open streamed requests. A delivered chunk
 * counts for the call and for its own request, which notes that itself.
 */
export class DraftProgress {
	readonly #restart: () => void;
	readonly #requests = new Set<() => void>();

	constructor(restart: () => void) {
		this.#restart = restart;
	}

	reported(): void {
		this.#restart();
		for (const request of [...this.#requests]) request();
	}

	delivered(): void {
		this.#restart();
	}

	/** Runs `listener` at every report until the returned function is called. */
	follow(listener: () => void): () => void {
		this.#requests.add(listener);
		return () => {
			this.#requests.delete(listener);
		};
	}
}

import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_REQUEST_TIMEOUT_MS,
	HOST_SAVE_TOTAL_TIMEOUT_MS,
	type HostFetchParams,
	type HostMethod,
} from "@draftyak/protocol/host-channel";

export interface Deadline {
	/** Starts the idle limit again, if there is one. The total never moves. */
	restart(): void;
	clear(): void;
}

/** Calls `expire` once: at the total or, with an idle limit, that long after the last restart. */
export function startDeadline(expire: () => void, totalMs: number, idleMs?: number): Deadline {
	let running = true;
	const clear = (): void => {
		running = false;
		clearTimeout(total);
		clearTimeout(idle);
	};
	const end = (): void => {
		if (!running) return;
		clear();
		expire();
	};
	const total = setTimeout(end, totalMs);
	const idle = idleMs === undefined ? undefined : setTimeout(end, idleMs);
	return {
		restart() {
			if (running) idle?.refresh();
		},
		clear,
	};
}

/**
 * A running ai_draft_generate call. The call and each streamed host/fetch in it end without
 * progress, and in any case at the total. The parent keeps the same limits and decides by its own.
 */
export class DraftCall {
	readonly #call: Deadline;
	readonly #requests = new Set<Deadline>();

	constructor(expire: () => void, totalMs: number) {
		this.#call = startDeadline(expire, totalMs, HOST_DRAFT_IDLE_TIMEOUT_MS);
	}

	/** A report sent to the parent is progress of the call and of every streamed request in it. */
	reported(): void {
		this.#call.restart();
		for (const request of this.#requests) request.restart();
	}

	/** The deadline of one streamed request. Its chunks are progress of that request and of the call. */
	request(expire: () => void, totalMs: number): Deadline {
		const own = startDeadline(expire, totalMs, HOST_DRAFT_IDLE_TIMEOUT_MS);
		this.#requests.add(own);
		return {
			restart: () => {
				own.restart();
				this.#call.restart();
			},
			clear: () => {
				own.clear();
				this.#requests.delete(own);
			},
		};
	}

	clear(): void {
		this.#call.clear();
	}
}

/**
 * The longest a host request may ask for. The child hears nothing of a saved answer's pieces, so a
 * saved fetch of a message keeps only its total here; the parent ends one that stands still.
 */
export function requestLimit(draft: DraftCall | undefined, saving?: boolean): number {
	if (saving !== undefined && typeof saving !== "boolean") throw new TypeError("Saving refused");
	if (draft === undefined) return saving ? HOST_SAVE_TOTAL_TIMEOUT_MS : HOST_REQUEST_TIMEOUT_MS;
	if (saving || !(draft instanceof DraftCall)) throw new TypeError("Draft refused");
	return HOST_DRAFT_TOTAL_TIMEOUT_MS;
}

export function isStreamedFetch(method: HostMethod, params: unknown): boolean {
	return method === "host/fetch" && (params as HostFetchParams).stream === true;
}

export function isSavedFetch(method: HostMethod, params: unknown): boolean {
	return method === "host/fetch" && (params as HostFetchParams).saveAs !== undefined;
}

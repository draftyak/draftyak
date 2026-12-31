import type { DeviceStatus } from "@draftyak/protocol/device-api";
import {
	createOwnerSettingsController,
	type OwnerSettingsPort,
} from "../settings/settings-controller.ts";
import type { DesktopReview } from "./desktop-bridge.ts";
import {
	type DesktopErrorCode,
	type DesktopHub,
	DesktopPlatformError,
	type DesktopReviewResult,
} from "./desktop-platform.ts";
import {
	type DesktopScreen,
	type DesktopView,
	mayReview,
	reviewOf,
	sameAccess,
	sameReview,
} from "./desktop-view.ts";

export type DesktopFailure =
	| "NOT_CONFIRMED"
	| "FORBIDDEN"
	| "NOT_PROVIDED"
	| "INVALID_DATA"
	| "UNAVAILABLE";

export interface DesktopReviewState {
	readonly rowId: string;
	/** What was asked for, which the row may no longer offer. */
	readonly request: DesktopReview;
	readonly status: "checking" | DesktopReviewResult["status"];
	readonly code: string | null;
}

interface DesktopState {
	readonly status: "hidden" | "loading" | "ready" | "failed" | "closed";
	readonly screen: DesktopScreen;
	/** What the hub last said about this device, asked again before every read shown with it. */
	readonly access: DeviceStatus | null;
	/** Stays while the same access is confirmed again; dropped once that changes or fails. */
	readonly view: DesktopView | null;
	readonly failure: DesktopFailure | null;
	readonly review: DesktopReviewState | null;
}

/** One rendering's state. Its actions do nothing once another snapshot has replaced it. */
export interface DesktopSnapshot extends DesktopState {
	readonly pageNumber: number;
	readonly canPrevious: boolean;
	readonly canNext: boolean;
	/** More rows exist than this list pages through. */
	readonly limitReached: boolean;
	readonly previousPage: () => void;
	readonly nextPage: () => void;
	readonly reload: () => void;
	/** Opens the pending review that a shown row offers, in the trusted window. */
	readonly openReview: (rowId: string) => void;
}

export interface DesktopController {
	getSnapshot(): DesktopSnapshot;
	subscribe(notify: () => void): () => void;
	/** Shows a screen, or the last one, and reads it from the hub. */
	show(screen?: DesktopScreen): void;
	/** Stops reading and drops what was shown. */
	hide(): void;
	/** For the event session: after a reconnect or an event, rechecks access and rereads. */
	refetch(signal: AbortSignal): Promise<void>;
	close(): Promise<void>;
}

export interface DesktopControllerOptions {
	readonly hub: DesktopHub;
	/** The typed settings client over the same platform. */
	readonly settings: OwnerSettingsPort;
}

export class DesktopRefreshError extends Error {
	constructor() {
		super("Desktop refresh failed");
		this.name = "DesktopRefreshError";
	}
}

type Positions = readonly (string | null)[];
type Outcome = "ready" | "failed" | "replaced";
interface Run {
	readonly abort: AbortController;
	readonly outcome: Promise<Outcome>;
}

const FIRST_PAGE: Positions = Object.freeze([null]);
const PAGE_LIMIT = 100;
const FAILURES: Readonly<Record<DesktopErrorCode, DesktopFailure>> = Object.freeze({
	INVALID_REQUEST: "UNAVAILABLE",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_PROVIDED",
	INVALID_RESPONSE: "INVALID_DATA",
	UNAVAILABLE: "UNAVAILABLE",
});

/**
 * Shows one screen at a time. Every read, page, reconnect, review and save first asks the hub
 * what this device may do, so an old page never acts on old rights.
 */
export function createDesktopController(options: DesktopControllerOptions): DesktopController {
	const { hub, settings: client } = options;
	const listeners = new Set<() => void>();
	let positions = FIRST_PAGE;
	let state: DesktopState = {
		status: "hidden",
		screen: "devices",
		access: null,
		view: null,
		failure: null,
		review: null,
	};
	let snapshot = present();
	let active: Run | undefined;
	let settled: Promise<unknown> = Promise.resolve();
	let reviewing: AbortController | undefined;
	let reviewed: Promise<void> = Promise.resolve();
	let closing: Promise<void> | undefined;

	const settings = createOwnerSettingsController({
		getOwnerSettings: (call) => client.getOwnerSettings(call),
		async putOwnerSettings(value, call) {
			const shown = state.access;
			const access = await hub.status(call?.signal ?? new AbortController().signal);
			if (shown === null || !sameAccess(shown, access) || !access.capabilities.includes("admin"))
				throw new DesktopPlatformError("FORBIDDEN");
			return client.putOwnerSettings(value, call);
		},
	});
	const unsubscribe = settings.subscribe(() => {
		if (state.view?.screen === "settings") publish({ view: settingsView() });
	});
	function settingsView(): DesktopView {
		return { screen: "settings", settings: settings.getSnapshot() };
	}

	function present(): DesktopSnapshot {
		const shown = state;
		const history = positions;
		const ready = shown.status === "ready";
		const next =
			shown.view?.screen === "devices" || shown.view?.screen === "audit"
				? shown.view.page.nextId
				: null;
		const current: DesktopSnapshot = Object.freeze({
			...shown,
			pageNumber: history.length,
			canPrevious: ready && history.length > 1,
			canNext: ready && next !== null && history.length < PAGE_LIMIT,
			limitReached: next !== null && history.length >= PAGE_LIMIT,
			previousPage(): void {
				if (snapshot === current && current.canPrevious) load(history.slice(0, -1));
			},
			nextPage(): void {
				if (snapshot === current && current.canNext) load([...history, next]);
			},
			reload(): void {
				if (snapshot === current && (ready || shown.status === "failed")) load(history);
			},
			openReview(rowId: string): void {
				if (snapshot === current && ready) openReview(rowId);
			},
		});
		return current;
	}

	function publish(change: Partial<DesktopState>): void {
		state = { ...state, ...change };
		const next = present();
		snapshot = next;
		for (const listener of [...listeners]) {
			if (snapshot !== next) break;
			try {
				void Promise.resolve(listener()).catch(() => {});
			} catch {
				// An observer cannot change a read or its join.
			}
		}
	}

	/** Replaces the current read. The new one begins once the old one has ended. */
	function begin(): Run {
		const previous = settled;
		const replaced = active;
		const done = Promise.withResolvers<Outcome>();
		const run: Run = { abort: new AbortController(), outcome: done.promise };
		active = run;
		settled = run.outcome;
		replaced?.abort.abort();
		void previous.then(() => execute(run)).then(done.resolve);
		return run;
	}

	function load(to: Positions, screen: DesktopScreen = state.screen): void {
		if (closing !== undefined) return;
		const moved = screen !== state.screen;
		if (moved) reviewing?.abort();
		positions = to;
		begin();
		publish({
			screen,
			status: "loading",
			failure: null,
			review: !moved && state.review?.status === "checking" ? state.review : null,
			...(moved ? { view: null } : {}),
		});
	}

	async function execute(run: Run): Promise<Outcome> {
		const { signal } = run.abort;
		const live = (): boolean => active === run && !signal.aborted;
		let access: DeviceStatus | null = null;
		let result: DesktopView | DesktopFailure = "UNAVAILABLE";
		try {
			if (live()) access = await hub.status(signal);
			if (access !== null && live()) {
				accept(access);
				if (live()) result = await read(access, signal);
			}
		} catch (error) {
			result = error instanceof DesktopPlatformError ? FAILURES[error.code] : "UNAVAILABLE";
		}
		if (active !== run) return "replaced";
		if (signal.aborted) result = "UNAVAILABLE";
		const failed = typeof result === "string";
		publish(
			typeof result === "string"
				? { status: "failed", access, view: null, failure: result }
				: { status: "ready", view: result, failure: null },
		);
		if (active !== run) return "replaced";
		return failed ? "failed" : "ready";
	}

	function accept(access: DeviceStatus): void {
		if (state.access !== null && sameAccess(state.access, access)) {
			if (state.access.testUpstreams !== access.testUpstreams) publish({ access });
			return;
		}
		positions = FIRST_PAGE;
		publish({ status: "loading", access, view: null, failure: null });
	}

	async function read(
		access: DeviceStatus,
		signal: AbortSignal,
	): Promise<DesktopView | DesktopFailure> {
		const { screen } = state;
		if (screen === "security") {
			const scheduling = access.confirmed ? await hub.scheduling(signal).catch(() => null) : null;
			return { screen, scheduling };
		}
		if (!access.confirmed) return "NOT_CONFIRMED";
		if (!access.capabilities.includes("read")) return "FORBIDDEN";
		const position = positions.at(-1) ?? null;
		if (screen === "devices") {
			const page = await hub.pageDevices(position, signal);
			return page.epoch === access.epoch ? { screen, page } : "UNAVAILABLE";
		}
		if (screen === "plugins") {
			try {
				return { screen, list: await hub.listPlugins(signal) };
			} catch (error) {
				// A hub without signed plugins answers everything but their list.
				if (!(error instanceof DesktopPlatformError)) throw error;
				if (error.code !== "UNAVAILABLE" || !error.answered) throw error;
				return "NOT_PROVIDED";
			}
		}
		if (screen === "audit") return { screen, page: await hub.pageAudit(position, signal) };
		await settings.refetch(signal);
		return settingsView();
	}

	function openReview(rowId: string): void {
		const shown = state.access;
		const request = reviewOf(state.view, rowId);
		if (state.review?.status === "checking" || request === null || !mayReview(shown, request))
			return;
		const abort = new AbortController();
		reviewing = abort;
		// A review that another screen stopped ends before this one begins.
		reviewed = reviewed.then(async () => {
			if (abort.signal.aborted) return;
			let result: DesktopReviewResult = { status: "UNAVAILABLE", code: null };
			try {
				const access = await hub.status(abort.signal);
				result =
					shown !== null &&
					sameAccess(shown, access) &&
					sameReview(request, reviewOf(state.view, rowId))
						? await hub.openReview(request, abort.signal)
						: { status: "STALE", code: null };
			} catch {
				// The fixed result covers every failure.
			}
			if (abort.signal.aborted) return;
			publish({ review: { rowId, request, ...result } });
			if (["STALE", "FORBIDDEN", "UNCONFIRMED", "INVALID"].includes(result.status)) begin();
		});
		publish({ review: { rowId, request, status: "checking", code: null } });
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		if (closing !== undefined || signal.aborted) throw new DesktopRefreshError();
		if (state.status === "hidden") return;
		const run = begin();
		const abort = (): void => run.abort.abort();
		signal.addEventListener("abort", abort, { once: true });
		let outcome = await run.outcome;
		// Whatever replaced this read began after it, so its result answers for both.
		while (outcome === "replaced" && active !== undefined) outcome = await active.outcome;
		signal.removeEventListener("abort", abort);
		if (closing !== undefined || signal.aborted || outcome === "failed")
			throw new DesktopRefreshError();
	}

	function stop(status: "hidden" | "closed"): void {
		const run = active;
		active = undefined;
		positions = FIRST_PAGE;
		publish({ status, access: null, view: null, failure: null, review: null });
		reviewing?.abort();
		run?.abort.abort();
	}

	return Object.freeze({
		getSnapshot: () => snapshot,
		subscribe(notify: () => void): () => void {
			if (closing !== undefined) return () => {};
			const listener = (): void => notify();
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		show: (screen?: DesktopScreen) => load(FIRST_PAGE, screen),
		hide(): void {
			if (closing === undefined && state.status !== "hidden") stop("hidden");
		},
		refetch,
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			const finished = Promise.withResolvers<void>();
			closing = finished.promise;
			unsubscribe();
			stop("closed");
			listeners.clear();
			void Promise.all([settled, reviewed, settings.close()]).then(() => finished.resolve());
			return closing;
		},
	});
}

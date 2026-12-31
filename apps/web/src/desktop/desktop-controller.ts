import type { DeviceStatus } from "@draftyak/protocol/device-api";
import {
	type AccountPage,
	answersStart,
	blocksStart,
	type GmailFlowStart,
	type GmailFlowStatus,
	hasLeft,
	isRunning,
	type MailboxRecord,
} from "../gmail-connection/gmail-records.ts";
import { type GmailSignInState, holdsUp, NO_SIGN_IN } from "../gmail-connection/sign-in-state.ts";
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
	| "UNAVAILABLE"
	| "UNREACHABLE";

export interface DesktopReviewState {
	readonly rowId: string;
	/** What was asked for, which the row may no longer offer. */
	readonly request: DesktopReview;
	readonly status: "checking" | DesktopReviewResult;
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
	readonly signIn: GmailSignInState;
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
	/** Starts a Gmail sign-in; the native app then asks for the client file and opens the browser. */
	readonly startSignIn: (start: GmailFlowStart) => void;
	/** Cancels the sign-in that is shown and still runs. */
	readonly cancelSignIn: () => void;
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

type SignInChange =
	| { readonly action: "start"; readonly start: GmailFlowStart }
	| { readonly action: "cancel"; readonly flowId: string };

const FIRST_PAGE: Positions = Object.freeze([null]);
const PAGE_LIMIT = 100;
/** Not every step of a sign-in leads to an event, so a running one is read again this often. */
const FOLLOW_MS = 2000;
/** The hub tells only after hours that a mailbox stands still, so open accounts are read again. */
const REREAD_MS = 300_000;
/** The hub and the native app end every step sooner, so the page waits no longer for one. */
const PATIENCE_MS = 60_000;
const FAILURES: Readonly<Record<DesktopErrorCode, DesktopFailure>> = Object.freeze({
	INVALID_REQUEST: "UNAVAILABLE",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_PROVIDED",
	INVALID_RESPONSE: "INVALID_DATA",
	UNAVAILABLE: "UNAVAILABLE",
	UNREACHABLE: "UNREACHABLE",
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
		signIn: NO_SIGN_IN,
	};
	let snapshot = present();
	let active: Run | undefined;
	let settled: Promise<unknown> = Promise.resolve();
	let reviewing: AbortController | undefined;
	let reviewed: Promise<void> = Promise.resolve();
	let signing = new AbortController();
	let signed: Promise<void> = Promise.resolve();
	/** Calls that the page no longer waits for. They still have to end before it has closed. */
	let overdue: Promise<unknown> = Promise.resolve();
	/** A start whose answer was lost, with the sign-in shown before it. The next reading settles it. */
	let unanswered: { readonly start: GmailFlowStart; readonly before: string | null } | undefined;
	/** The ended sign-in that the hub still has to finish, and since when it is shown so. */
	let unfinished: { readonly id: string; readonly since: number } | undefined;
	let following: ReturnType<typeof setTimeout> | undefined;
	/** The last sound reading showed a sign-in that can still change. */
	let changing = false;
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
			shown.view?.screen === "devices" ||
			shown.view?.screen === "accounts" ||
			shown.view?.screen === "audit"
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
			startSignIn(start: GmailFlowStart): void {
				if (snapshot === current && ready && shown.view?.screen === "accounts")
					changeSignIn({ action: "start", start });
			},
			cancelSignIn(): void {
				const flow = shown.view?.screen === "accounts" ? shown.view.flow : null;
				if (snapshot === current && ready && flow !== null && isRunning(flow))
					changeSignIn({ action: "cancel", flowId: flow.id });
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
		clearTimeout(following);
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
			signIn: { ...state.signIn, refusal: null },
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
				: { status: "ready", view: result, failure: null, signIn: signInOver(result) },
		);
		if (active !== run) return "replaced";
		if (state.view?.screen === "accounts") changing = holdsUp(state.view.flow, state.signIn);
		else if (state.failure !== "UNAVAILABLE" && state.failure !== "UNREACHABLE") changing = false;
		if (state.screen === "accounts" && (changing || !failed))
			following = setTimeout(begin, changing ? FOLLOW_MS : REREAD_MS);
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
		if (screen === "accounts") {
			// The accounts come last, so they hold every mailbox that this sign-in may have connected.
			const flow = access.capabilities.includes("admin") ? await hub.gmailFlow(signal) : null;
			const page = await hub.pageAccounts(position, signal);
			const mailboxes = await mailboxesOf(page, position, signal).catch(() => null);
			return { screen, page, flow, mailboxes };
		}
		if (screen === "plugins") return { screen, list: await hub.listPlugins(signal) };
		if (screen === "audit") return { screen, page: await hub.pageAudit(position, signal) };
		await settings.refetch(signal);
		return settingsView();
	}

	/** Both lists go by the account's id, but this one comes in smaller pages. */
	async function mailboxesOf(
		{ accounts }: AccountPage,
		afterId: string | null,
		signal: AbortSignal,
	): Promise<readonly MailboxRecord[]> {
		const last = accounts.at(-1)?.account.id ?? "";
		const found: MailboxRecord[] = [];
		let from = afterId;
		do {
			const { mailboxes, nextId } = await hub.pageMailboxes(from, signal);
			found.push(...mailboxes);
			from = nextId;
		} while (from !== null && from < last && found.length < accounts.length);
		return found;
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
			let status: DesktopReviewResult = "UNAVAILABLE";
			try {
				const access = await hub.status(abort.signal);
				status =
					shown !== null &&
					sameAccess(shown, access) &&
					sameReview(request, reviewOf(state.view, rowId))
						? await hub.openReview(request, abort.signal)
						: "STALE";
			} catch {
				// The fixed result covers every failure.
			}
			if (abort.signal.aborted) return;
			publish({ review: { rowId, request, status } });
			if (status === "STALE" || status === "FORBIDDEN") begin();
		});
		publish({ review: { rowId, request, status: "checking" } });
	}

	/** Some failures at the hub keep a sign-in from being finished there until it restarts. */
	function stalledIn(flow: GmailFlowStatus | null): string | null {
		if (flow === null || isRunning(flow) || !blocksStart(flow)) {
			unfinished = undefined;
			return null;
		}
		const now = performance.now();
		if (unfinished?.id !== flow.id) unfinished = { id: flow.id, since: now };
		return now - unfinished.since < PATIENCE_MS ? null : flow.id;
	}

	function signInOver(view: DesktopView): GmailSignInState {
		if (view.screen !== "accounts") return state.signIn;
		const { flow, page } = view;
		const signIn = { ...state.signIn, stalled: stalledIn(flow) };
		const asked = unanswered;
		unanswered = undefined;
		if (flow === null) return signIn;
		// A success is not repeated once its mailbox is signed out, being disconnected or gone.
		if (hasLeft(flow, page, positions.length === 1)) return { ...signIn, seen: null };
		const own = asked !== undefined && flow.id !== asked.before && answersStart(asked.start, flow);
		if (!own && !isRunning(flow)) return signIn;
		return { ...signIn, seen: flow.id, ...(own ? { started: flow.id, refusal: null } : {}) };
	}

	async function inTime<Value>(answer: Promise<Value>): Promise<Value> {
		const limit = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			overdue = Promise.allSettled([overdue, answer]);
			limit.reject(new DesktopPlatformError("UNREACHABLE"));
		}, PATIENCE_MS);
		try {
			return await Promise.race([answer, limit.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** One change to a Gmail sign-in at a time. Whatever came of it, the screen reads again. */
	function changeSignIn(change: SignInChange): void {
		const shown = state.access;
		if (state.signIn.sending !== null || !shown?.capabilities.includes("admin")) return;
		const before = state.view?.screen === "accounts" ? (state.view.flow?.id ?? null) : null;
		const { signal } = signing;
		signed = signed.then(async () => {
			let flow: GmailFlowStatus | null = null;
			let code: DesktopErrorCode | "STALE" | null = null;
			let sent = false;
			try {
				if (sameAccess(shown, await inTime(hub.status(signal)))) {
					sent = true;
					flow = await inTime(
						change.action === "start"
							? hub.startGmailFlow(change.start, signal)
							: hub.cancelGmailFlow(change.flowId, signal),
					);
				} else code = "STALE";
			} catch (error) {
				code = error instanceof DesktopPlatformError ? error.code : "UNAVAILABLE";
			}
			const lost = sent && (code === "UNREACHABLE" || code === "INVALID_RESPONSE");
			if (signal.aborted) return;
			unanswered = change.action === "start" && lost ? { start: change.start, before } : undefined;
			endSignInChange(change, flow, code, lost);
		});
		publish({ signIn: { ...state.signIn, sending: change.action, refusal: null } });
	}

	function endSignInChange(
		change: SignInChange,
		flow: GmailFlowStatus | null,
		code: DesktopErrorCode | "STALE" | null,
		lost: boolean,
	): void {
		const signIn: GmailSignInState = {
			...state.signIn,
			sending: null,
			refusal: code === null ? null : { action: change.action, code },
			...(change.action === "start" && flow !== null ? { started: flow.id, seen: flow.id } : {}),
			...(change.action === "cancel" && (flow !== null || lost)
				? { cancelled: change.flowId }
				: {}),
		};
		if (state.screen !== "accounts") {
			publish({ signIn });
			return;
		}
		// No step may be guessed from an answer that failed its checks, so none is shown.
		if (code === "INVALID_RESPONSE") {
			clearTimeout(following);
			changing = false;
			const run = active;
			active = undefined;
			publish({ status: "failed", view: null, failure: "INVALID_DATA", signIn });
			run?.abort.abort();
			return;
		}
		publish({
			signIn,
			...(flow !== null && state.view?.screen === "accounts"
				? { view: { ...state.view, flow }, review: null }
				: {}),
		});
		// The hub named this sign-in, so the screen follows it also when the next reading fails.
		if (flow !== null && holdsUp(flow, signIn)) changing = true;
		begin();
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
		clearTimeout(following);
		changing = false;
		const run = active;
		active = undefined;
		positions = FIRST_PAGE;
		publish({
			status,
			access: null,
			view: null,
			failure: null,
			review: null,
			signIn: NO_SIGN_IN,
		});
		reviewing?.abort();
		signing.abort();
		signing = new AbortController();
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
			void Promise.all([settled, reviewed, signed, settings.close()])
				.then(() => overdue)
				.then(() => finished.resolve());
			return closing;
		},
	});
}

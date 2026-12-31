import { useState, useSyncExternalStore } from "react";
import type { DesktopReviewResult } from "../../../apps/web/src/index.ts";
import { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import type { PlanHost, PlanOperation } from "./host.ts";

/** How often the hub is asked while an operation is with the owner. */
const RECHECK_MS = 2_000;
/** The review (2 minutes), the sign-in (5) and a revocation that OpenAI doesn't answer (2). */
const WAIT_MS = 9 * 60_000;

export type PlanRead =
	| { readonly status: "checking" | "failed" }
	| { readonly status: "ready"; readonly state: SiwcState };

/** The owner's last press, until an approval window opened for it. */
export interface PlanPress {
	readonly part: symbol;
	readonly status: "opening" | Exclude<DesktopReviewResult, "opened">;
}

/** The operation whose approval window opened last. A press that opened none leaves it alone. */
export interface PlanRequest {
	readonly part: symbol;
	readonly kind: PlanOperation;
	/** What the hub said before there was a result. */
	readonly before: SiwcState;
	readonly until: number;
	/** "done": the hub shows a result since the approval window opened. */
	readonly status: "opened" | "done";
}

interface PlanSnapshot {
	readonly read: PlanRead;
	readonly press: PlanPress | null;
	readonly request: PlanRequest | null;
}

interface PlanStore {
	readonly getSnapshot: () => PlanSnapshot;
	/** Tells one more part of every change, until the result is called. */
	readonly join: (changed: () => void) => () => void;
	readonly retry: () => void;
	readonly ask: (kind: PlanOperation, part: symbol) => Promise<void>;
}

export interface Plan {
	readonly read: PlanRead;
	/** An approval window is on its way, whichever part asked for it. */
	readonly opening: boolean;
	/** This part's own press and operation, so that the words about them show once on the page. */
	readonly press: PlanPress | null;
	readonly request: PlanRequest | null;
	readonly retry: () => void;
	/** Opens the operation's review. */
	readonly ask: (kind: PlanOperation) => void;
}

const told = ({ signIn, planUsage, account, notice }: SiwcState): string =>
	JSON.stringify([signIn, planUsage, account, notice]);

/** An earlier operation may still change the state, so only what this kind leads to is its result. */
const isResult = (kind: PlanOperation, { signIn, notice }: SiwcState): boolean =>
	kind === "ai.credential-disconnect"
		? signIn === "signed-out"
		: signIn === "signed-in" || signIn === "declined" || notice?.kind === "transfer-expired";

/** Only the hub's state tells what became of the operation. */
function settled(snapshot: PlanSnapshot): PlanSnapshot {
	const { read, request } = snapshot;
	if (request?.status !== "opened" || read.status !== "ready") return snapshot;
	if (told(read.state) === told(request.before)) return snapshot;
	const status = isResult(request.kind, read.state) ? "done" : "opened";
	return { ...snapshot, request: { ...request, before: read.state, status } };
}

function createPlan(host: PlanHost, instanceId: string): PlanStore {
	const parts = new Set<() => void>();
	let snapshot: PlanSnapshot = { read: { status: "checking" }, press: null, request: null };
	let reading: AbortController | null = null;
	let timer: ReturnType<typeof setInterval> | undefined;

	function publish(changes: Partial<PlanSnapshot>): void {
		snapshot = settled({ ...snapshot, ...changes });
		pace();
		for (const changed of [...parts]) changed();
	}

	/** The hub is asked on a timer only while an approval is open and a part shows it. */
	function pace(): void {
		if (parts.size > 0 && snapshot.request?.status === "opened") {
			timer ??= setInterval(recheck, RECHECK_MS);
			return;
		}
		clearInterval(timer);
		timer = undefined;
	}

	function recheck(): void {
		const { request } = snapshot;
		if (request !== null && Date.now() >= request.until) publish({ request: null });
		// A slow answer still counts, so the next question waits for it.
		else if (reading === null) check();
	}

	async function read(): Promise<void> {
		reading?.abort();
		const abort = new AbortController();
		reading = abort;
		let next: PlanRead = { status: "failed" };
		try {
			const state = SiwcState.parse(await host.readState(instanceId, abort.signal));
			next = { status: "ready", state };
		} catch {
			// An answer outside its form counts as none.
		}
		if (reading !== abort) return;
		reading = null;
		publish({ read: next });
	}
	const check = (): void => void read();

	/** Nobody sees the plan now, and whoever comes back mustn't read what it was. */
	function rest(): void {
		window.removeEventListener("focus", check);
		reading?.abort();
		reading = null;
		snapshot = { ...snapshot, read: { status: "checking" } };
		pace();
	}

	return {
		getSnapshot: () => snapshot,
		join(changed) {
			parts.add(changed);
			// The approval window and the browser have the focus while the owner is there.
			window.addEventListener("focus", check);
			// Whatever brought the part up, such as a failed draft, may have changed the state too.
			check();
			pace();
			return () => {
				parts.delete(changed);
				// The next screen's part joins in the same step, and nothing starts over for it.
				queueMicrotask(() => {
					if (parts.size === 0) rest();
				});
			};
		},
		retry() {
			publish({ read: { status: "checking" } });
			check();
		},
		async ask(kind, part) {
			const { approvals } = host;
			const { press, read: now } = snapshot;
			if (approvals === null || now.status !== "ready" || press?.status === "opening") return;
			publish({ press: { part, status: "opening" } });
			let status: DesktopReviewResult = "UNAVAILABLE";
			try {
				status = await approvals.adminOpen(kind, [instanceId]);
			} catch {
				// The owner reads that the window may not be open, never the error.
			}
			if (status === "opened") {
				const until = Date.now() + WAIT_MS;
				publish({ press: null, request: { part, kind, before: now.state, until, status } });
				return;
			}
			publish({ press: { part, status } });
			// The hub refused what this part shows, so it may show something old.
			if (status === "STALE" || status === "FORBIDDEN") check();
		},
	};
}

const plans = new WeakMap<PlanHost, Map<string, PlanStore>>();

/** The one copy of an instance's state, so no two parts on the page can contradict each other. */
function planOf(host: PlanHost, instanceId: string): PlanStore {
	const made = plans.get(host) ?? new Map<string, PlanStore>();
	plans.set(host, made);
	const plan = made.get(instanceId) ?? createPlan(host, instanceId);
	made.set(instanceId, plan);
	return plan;
}

/** One instance's sign-in as the hub tells it, and the operation the owner last asked for here. */
export function usePlan(host: PlanHost, instanceId: string): Plan {
	const [part] = useState(() => Symbol("plan part"));
	const { join, getSnapshot, retry, ask } = planOf(host, instanceId);
	const { read, press, request } = useSyncExternalStore(join, getSnapshot);
	return {
		read,
		opening: press?.status === "opening",
		press: press?.part === part ? press : null,
		request: request?.part === part ? request : null,
		retry,
		ask: (kind) => void ask(kind, part),
	};
}

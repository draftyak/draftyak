import { parseStrict } from "@draftyak/protocol/jcs";
import type { DesktopReviewResult, SpaPlatform } from "@draftyak/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import type { PlanHost, PlanOperation } from "./host.ts";

// Well above the longest answer: five short members, one of them an address of 254 characters.
const STATE_LENGTH = 1024;
/** How often the hub is asked while an operation is with the owner. */
const RECHECK_MS = 2_000;
/** The review (2 minutes), the sign-in (5) and a revocation that OpenAI doesn't answer (2). */
const WAIT_MS = 9 * 60_000;

/** Reads the hub's state route through the app's own transport. */
export function planStateReader(
	platform: Pick<SpaPlatform, "fetch">,
	baseUrl: URL,
): PlanHost["readState"] {
	return async (instanceId, signal) => {
		const path = `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/siwc`;
		const response = await platform.fetch(new Request(new URL(path, baseUrl), { signal }));
		const text = await response.text();
		if (response.status !== 200 || text.length > STATE_LENGTH) throw new Error("State unavailable");
		return parseStrict(text);
	};
}

export type PlanRead =
	| { readonly status: "checking" | "failed" }
	| { readonly status: "ready"; readonly state: SiwcState };

export interface PlanRequest {
	readonly kind: PlanOperation;
	/** What the hub said when the owner asked. */
	readonly before: SiwcState;
	/** "changed": the hub says something else since the approval window opened. */
	readonly status: "opening" | "changed" | DesktopReviewResult;
}

export interface Plan {
	readonly read: PlanRead;
	readonly request: PlanRequest | null;
	readonly retry: () => void;
	/** Opens the operation's review. */
	readonly ask: (kind: PlanOperation) => void;
}

const told = ({ signIn, planUsage, account, notice }: SiwcState): string =>
	JSON.stringify([signIn, planUsage, account, notice]);

/** One instance's sign-in as the hub tells it, and the operation the owner last asked for here. */
export function usePlan(host: PlanHost, instanceId: string): Plan {
	const [read, setRead] = useState<PlanRead>({ status: "checking" });
	const [request, setRequest] = useState<PlanRequest | null>(null);
	const latest = useRef<AbortController | null>(null);
	const waiting = request?.status === "opened";
	// Only the hub's state tells what became of the operation.
	if (waiting && read.status === "ready" && told(read.state) !== told(request.before))
		setRequest({ ...request, status: "changed" });

	const check = useCallback(async (): Promise<void> => {
		latest.current?.abort();
		const abort = new AbortController();
		latest.current = abort;
		let next: PlanRead = { status: "failed" };
		try {
			const state = SiwcState.parse(await host.readState(instanceId, abort.signal));
			next = { status: "ready", state };
		} catch {
			// An answer outside its form counts as none.
		}
		if (!abort.signal.aborted) setRead(next);
	}, [host, instanceId]);

	useEffect(() => {
		// The approval window and the browser have the focus while the owner is there.
		const again = (): void => void check();
		again();
		window.addEventListener("focus", again);
		return () => {
			window.removeEventListener("focus", again);
			latest.current?.abort();
		};
	}, [check]);

	useEffect(() => {
		if (!waiting) return;
		let timer: ReturnType<typeof setTimeout>;
		let done = false;
		const next = (): void => {
			timer = setTimeout(async () => {
				await check();
				if (!done) next();
			}, RECHECK_MS);
		};
		next();
		const end = setTimeout(() => setRequest(null), WAIT_MS);
		return () => {
			done = true;
			clearTimeout(timer);
			clearTimeout(end);
		};
	}, [check, waiting]);

	const open = async (kind: PlanOperation): Promise<void> => {
		const { approvals } = host;
		if (approvals === null || read.status !== "ready") return;
		const asked = { kind, before: read.state };
		setRequest({ ...asked, status: "opening" });
		let status: DesktopReviewResult = "UNAVAILABLE";
		try {
			status = await approvals.adminOpen(kind, [instanceId]);
		} catch {
			// The owner reads that the window may not be open, never the error.
		}
		setRequest({ ...asked, status });
		// The hub refused what this part shows, so it may show something old.
		if (status === "STALE" || status === "FORBIDDEN") void check();
	};

	return {
		read,
		request,
		retry() {
			setRead({ status: "checking" });
			void check();
		},
		ask: (kind) => void open(kind),
	};
}

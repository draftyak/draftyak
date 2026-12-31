import { AUDIT_STEPS_EVERY_MS, type AuditChain } from "../audit/chain.ts";
import type { ExtensionLogEntry } from "../extensions/registry.ts";
import { nextTick, type TimerClock } from "../kernel/clock.ts";
import { SchedulerLoop } from "../outbox/scheduler-loop.ts";
import type { HubStore } from "../store/store.ts";
import { clearRemovedTexts } from "../sync/removed-texts.ts";
import type { HubLifecycle } from "./state.ts";

export interface MaintenanceOptions {
	readonly lifecycle: Pick<HubLifecycle, "state">;
	readonly clock: TimerClock;
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly log?: ((entry: ExtensionLogEntry) => void) | undefined;
}
/** What one step did, and whether its task needs another one. */
interface Step {
	readonly count: number;
	readonly more: boolean;
}
interface Task {
	readonly name: string;
	readonly step: (wall: number) => Step;
	/** Monotonic. */
	dueAt: number;
	count: number;
}

const DAY_MS = 24 * 60 * 60_000;
/** The events that name a job are kept this long too. */
const JOB_KEPT_MS = 7 * DAY_MS;
/** The wait between two steps, for other work. */
const PAUSE_MS = 20;
export const MAINTENANCE_ROWS: number = 100;
export const MAINTENANCE_PAGES: number = 256;

const expired = (table: string, kept = ""): string =>
	`DELETE FROM main.${table} WHERE id IN(SELECT id FROM main.${table} AS old WHERE expires_at<?${kept} LIMIT ?)`;
// An approval keeps the challenge that it answered.
const CHALLENGES = [
	expired(
		"approval_challenges",
		" AND NOT EXISTS(SELECT 1 FROM main.approvals WHERE challenge_id=old.id)",
	),
	expired("native_admin_challenges"),
	expired("native_backup_challenges"),
	expired("pair_confirm_operations"),
	expired("pending_admin_operations"),
];
// A scan reads the job it names, however old.
const JOBS = [
	"DELETE FROM main.jobs WHERE id IN(SELECT id FROM main.jobs WHERE state IN('SUCCEEDED','FAILED','CANCELLED') AND max(created_at,next_at)<? AND id NOT IN(SELECT job_id FROM main.sync_scans) LIMIT ?)",
];

/**
 * The unlocked hub's housekeeping, about once a day: a full read of the audit log, and the removal
 * of old pre-upgrade copies, settled or expired challenges, finished jobs, what deleted texts left
 * in the search index and unused file pages.
 * Each tick does one short step, and a task that fails is tried again the next day.
 */
export function startMaintenance({
	lifecycle,
	clock,
	store,
	audit,
	log,
}: MaintenanceOptions): SchedulerLoop {
	const clear = (before: number, statements: readonly string[]): Step =>
		store.write((tx) => {
			const removed = statements.map((sql) => tx.run(sql, [before, MAINTENANCE_ROWS]).changes);
			return {
				count: removed.reduce((sum, rows) => sum + rows, 0),
				more: removed.includes(MAINTENANCE_ROWS),
			};
		});
	const task = (name: string, step: Task["step"]): Task => ({ name, step, dueAt: 0, count: 0 });
	const tasks = [
		task("audit", () => {
			const { rows, more } = store.read((db) => audit.verifyStep(db));
			return { count: rows, more };
		}),
		task("snapshots", () => ({ count: store.expireSnapshots(), more: false })),
		task("challenges", (wall) => clear(wall - DAY_MS, CHALLENGES)),
		task("jobs", (wall) => clear(wall - JOB_KEPT_MS, JOBS)),
		task("texts", () => store.write((tx) => clearRemovedTexts(tx))),
		task("space", () => {
			const count = store.releaseFreePages(MAINTENANCE_PAGES);
			return { count, more: count === MAINTENANCE_PAGES };
		}),
	];
	const report = (level: "info" | "warn", action: string, refs: Record<string, string>): void => {
		try {
			log?.(Object.freeze({ module: "hub", level, action, refs: Object.freeze(refs) }));
		} catch {
			// A failing sink never stops the hub.
		}
	};
	const loop = new SchedulerLoop({
		clock,
		gate: { state: () => (lifecycle.state === "ready" ? "running" : "paused") },
		tick: ({ now }) => {
			const due = tasks.find(({ dueAt }) => dueAt <= now.mono);
			if (!due) return nextTick(now.mono, Math.min(...tasks.map(({ dueAt }) => dueAt)));
			const action = `maintenance.${due.name}`;
			try {
				const { count, more } = due.step(now.wall);
				due.count += count;
				if (more) return PAUSE_MS;
				report("info", action, { count: String(due.count) });
			} catch {
				report("warn", `${action}_failed`, {});
			}
			due.count = 0;
			due.dueAt = now.mono + AUDIT_STEPS_EVERY_MS;
			return PAUSE_MS;
		},
	});
	loop.start();
	return loop;
}

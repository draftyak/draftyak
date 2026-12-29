import type { BackupPort, BackupState } from "../../src/recovery/backup-port.ts";

/** When the tests happen. The last backup was a day before. */
export const NOW: number = Date.UTC(2026, 11, 28, 22, 41);
export const DAY: number = 24 * 3_600_000;

export const backupState = (changes: Partial<BackupState> = {}): BackupState => ({
	step: "idle",
	percent: null,
	silent: false,
	code: null,
	last: NOW - DAY,
	...changes,
});

export type BackupCall = Exclude<keyof BackupPort, "watch">;

/** Stands in for the native app: it answers with `now` unless a test holds the next answer. */
export interface FakeBackups extends BackupPort {
	now: BackupState;
	readonly asked: readonly BackupCall[];
	/** How many cards listen for announced changes. */
	readonly watching: number;
	announce(): void;
	/** Keeps the next answer to this call back until the test settles it. */
	hold(call: BackupCall): PromiseWithResolvers<BackupState>;
}

export function fakeBackups(first: BackupState): FakeBackups {
	const asked: BackupCall[] = [];
	const listeners = new Set<() => void>();
	const held = new Map<BackupCall, PromiseWithResolvers<BackupState>[]>();
	async function answer(call: BackupCall): Promise<BackupState> {
		asked.push(call);
		return held.get(call)?.shift()?.promise ?? backups.now;
	}
	const backups: FakeBackups = {
		now: first,
		asked,
		get watching() {
			return listeners.size;
		},
		announce() {
			for (const listener of [...listeners]) listener();
		},
		hold(call) {
			const next = Promise.withResolvers<BackupState>();
			void next.promise.catch(() => {});
			held.set(call, [...(held.get(call) ?? []), next]);
			return next;
		},
		state: () => answer("state"),
		start: () => answer("start"),
		choose: () => answer("choose"),
		stop: () => answer("stop"),
		watch(changed) {
			const listener = () => changed();
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return backups;
}

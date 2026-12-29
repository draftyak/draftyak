import { DesktopShellError } from "../desktop/desktop-bridge.ts";
import { refusalCode } from "../desktop/shell-refusals.ts";
import { createSnapshotStore } from "../platform/snapshot-store.ts";
import type { BackupPort, BackupState } from "./backup-port.ts";

export type BackupAction = "start" | "choose" | "stop";

export interface BackupSnapshot {
	/** null until the native app has answered. */
	readonly state: BackupState | null;
	/** Why it is time for a backup, if it is. */
	readonly due: "first" | "old" | null;
	/** What the owner asked for and the native app hasn't answered yet. */
	readonly asking: BackupAction | null;
	/** The fixed code of why the last press led to nothing. */
	readonly refusal: string | null;
}

export interface BackupController {
	readonly getSnapshot: () => BackupSnapshot;
	readonly subscribe: (notify: () => void) => () => void;
	/** Someone looks at the backups until the result is called. Nothing is asked before or after. */
	open(): () => void;
	/** Does nothing while another action waits for its answer. */
	act(action: BackupAction): void;
	close(): void;
}

const OLD_MS = 30 * 24 * 3_600_000;
/** The native app announces each change, but an announcement can get lost. */
const ASK_AGAIN_MS = 5_000;
/** A call that the native app's own rules refuse never gets an answer. */
const ANSWER_WITHIN_MS = 30_000;

/** Asks the native app how far a backup is, and passes on what its owner wants. */
export function createBackupController(
	port: BackupPort,
	now: () => number = Date.now,
): BackupController {
	const store = createSnapshotStore<BackupSnapshot>(
		Object.freeze({ state: null, due: null, asking: null, refusal: null }),
	);
	let calls = 0;
	let newest = 0;
	let lookers = 0;
	let reading = false;
	let readAgain = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopWatching = (): void => {};
	let closed = false;

	function show(changes: Partial<BackupSnapshot>): void {
		store.publish(Object.freeze({ ...store.getSnapshot(), ...changes }));
	}

	function dueWith(last: number | null): BackupSnapshot["due"] {
		if (last === null) return "first";
		return now() - last > OLD_MS ? "old" : null;
	}

	/** Shows the answer unless a later question has been answered already. */
	async function ask(question: () => Promise<BackupState>): Promise<void> {
		const call = ++calls;
		const late = Promise.withResolvers<never>();
		const limit = setTimeout(
			() => late.reject(new DesktopShellError("SHELL_TIMED_OUT")),
			ANSWER_WITHIN_MS,
		);
		try {
			const state = await Promise.race([question(), late.promise]);
			if (call < newest) return;
			newest = call;
			show({ state, due: dueWith(state.last) });
		} finally {
			clearTimeout(limit);
		}
	}

	function read(): void {
		clearTimeout(timer);
		if (lookers === 0) return;
		// The running question may have been answered before the change that this call is about.
		readAgain = reading;
		if (reading) return;
		reading = true;
		void ask(() => port.state())
			.catch(() => {})
			.then(() => {
				reading = false;
				if (readAgain) read();
				else if (lookers > 0 && store.getSnapshot().state?.step !== "idle")
					timer = setTimeout(read, ASK_AGAIN_MS);
			});
	}

	async function run(action: BackupAction): Promise<void> {
		show({ asking: action, refusal: null });
		try {
			await ask(() => port[action]());
			show({ asking: null });
		} catch (error) {
			show({ asking: null, refusal: refusalCode(error) });
		}
		read();
	}

	function rest(): void {
		stopWatching();
		clearTimeout(timer);
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		open(): () => void {
			if (closed) return () => {};
			lookers += 1;
			if (lookers === 1) {
				show({ refusal: null });
				stopWatching = port.watch(read);
				read();
			}
			let looks = true;
			return () => {
				if (!looks || closed) return;
				looks = false;
				lookers -= 1;
				if (lookers === 0) rest();
			};
		},
		act(action: BackupAction): void {
			if (lookers > 0 && store.getSnapshot().asking === null) void run(action);
		},
		close(): void {
			if (closed) return;
			closed = true;
			lookers = 0;
			rest();
			store.end(store.getSnapshot());
		},
	});
}

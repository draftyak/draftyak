import {
	type DesktopShell,
	DesktopShellError,
	type ShellState,
} from "../../src/desktop/desktop-bridge.ts";

export const shellState = (changes: Partial<ShellState> = {}): ShellState => ({
	mode: "hub",
	hub: "starting",
	code: null,
	device: "none",
	...changes,
});

type Call = Exclude<keyof DesktopShell, "watch">;

/** Stands in for the native app: it answers with `now` unless a test holds the next answer. */
export interface FakeShell extends DesktopShell {
	now: ShellState;
	readonly asked: readonly Call[];
	readonly chosen: readonly string[];
	/** How many pages listen for announced changes. */
	readonly watching: number;
	announce(): void;
	/** Keeps the next answer to this call back until the test settles it. */
	hold(call: Call): PromiseWithResolvers<ShellState>;
	refuse(call: Call, code: string): void;
}

export function fakeShell(first: ShellState = shellState()): FakeShell {
	const asked: Call[] = [];
	const chosen: string[] = [];
	const listeners = new Set<() => void>();
	const held = new Map<Call, PromiseWithResolvers<ShellState>[]>();
	async function answer(call: Call): Promise<ShellState> {
		asked.push(call);
		return held.get(call)?.shift()?.promise ?? shell.now;
	}
	const shell: FakeShell = {
		now: first,
		asked,
		chosen,
		get watching() {
			return listeners.size;
		},
		announce() {
			for (const listener of [...listeners]) listener();
		},
		hold(call) {
			const next = Promise.withResolvers<ShellState>();
			void next.promise.catch(() => {});
			held.set(call, [...(held.get(call) ?? []), next]);
			return next;
		},
		refuse(call, code) {
			shell.hold(call).reject(new DesktopShellError(code));
		},
		state: () => answer("state"),
		async selectMode(mode) {
			chosen.push(mode);
			return answer("selectMode");
		},
		retry: () => answer("retry"),
		openSetup: () => answer("openSetup"),
		openRestore: () => answer("openRestore"),
		openPairing: () => answer("openPairing"),
		forget: () => answer("forget"),
		watch(changed) {
			const listener = () => changed();
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return shell;
}

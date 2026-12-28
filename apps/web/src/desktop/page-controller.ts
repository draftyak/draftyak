import { createSnapshotStore } from "../platform/snapshot-store.ts";
import {
	type DesktopShell,
	DesktopShellError,
	type ShellMode,
	type ShellState,
} from "./desktop-bridge.ts";
import {
	FIRST_PAGE,
	isSettled,
	nextPage,
	type PageEvent,
	type PageState,
	type ShellCommand,
} from "./page-state.ts";
import { refusalCode } from "./shell-refusals.ts";

export interface PageController {
	getSnapshot(): PageState;
	subscribe(notify: () => void): () => void;
	/** Asks the native app for its state, once more if a question is already on its way. */
	refresh(): void;
	/** Does nothing while another command runs. */
	run(command: Exclude<ShellCommand, "selectMode">): void;
	selectMode(mode: ShellMode): Promise<ShellState>;
	/** Shows the choice again where the hub runs, while nothing is set up yet. */
	chooseAgain(): void;
	close(): void;
}

const ASK_AGAIN_MS = 2_000;
/** Where nothing changes by itself, the native app announces every change. One can get lost. */
const ASK_SETTLED_MS = 30_000;
/** The native app answers at once, but a call that its own rules refuse never gets an answer. */
const ANSWER_WITHIN_MS = 15_000;

/** Asks the native app, passes the owner's commands on and keeps the newest answer. */
export function createPageController(shell: DesktopShell): PageController {
	const store = createSnapshotStore<PageState>(FIRST_PAGE);
	let calls = 0;
	let asking = false;
	let askAgain = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const ended = Promise.withResolvers<never>();
	void ended.promise.catch(() => {});

	/** Waits for one answer, but neither for ever nor longer than the page is there. */
	async function answerTo(call: () => Promise<ShellState>): Promise<ShellState> {
		const late = Promise.withResolvers<never>();
		const limit = setTimeout(
			() => late.reject(new DesktopShellError("SHELL_TIMED_OUT")),
			ANSWER_WITHIN_MS,
		);
		try {
			return await Promise.race([call(), late.promise, ended.promise]);
		} finally {
			clearTimeout(limit);
		}
	}

	function dispatch(event: PageEvent): void {
		const page = store.getSnapshot();
		const next = nextPage(page, event);
		if (next !== page) store.publish(Object.freeze(next));
	}

	function rest(): void {
		clearTimeout(timer);
		if (closed || asking) return;
		if (askAgain) refresh();
		else
			timer = setTimeout(refresh, isSettled(store.getSnapshot()) ? ASK_SETTLED_MS : ASK_AGAIN_MS);
	}

	function refresh(): void {
		if (closed) return;
		// The running question may have been answered before the change that this call is about.
		askAgain = asking;
		if (asking) return;
		clearTimeout(timer);
		asking = true;
		const call = ++calls;
		void answerTo(() => shell.state())
			.then(
				(state): PageEvent => ({ type: "answered", call, shell: state }),
				(): PageEvent => ({ type: "unanswered", call }),
			)
			.then((event) => {
				asking = false;
				if (closed) return;
				dispatch(event);
				rest();
			});
	}

	async function command(
		name: ShellCommand,
		action: () => Promise<ShellState>,
	): Promise<ShellState> {
		if (closed || store.getSnapshot().running !== null) throw new DesktopShellError("SHELL_BUSY");
		const call = ++calls;
		dispatch({ type: "started", call, command: name });
		try {
			const state = await answerTo(action);
			if (!closed) dispatch({ type: "answered", call, shell: state });
			return state;
		} catch (error) {
			if (!closed) dispatch({ type: "refused", call, code: refusalCode(error) });
			throw error;
		} finally {
			// Something newer was read meanwhile, or nothing at all: only a new question settles it.
			if (store.getSnapshot().asOf === call) rest();
			else refresh();
		}
	}

	const stopWatching = shell.watch(refresh);
	refresh();
	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		refresh,
		run(name: Exclude<ShellCommand, "selectMode">): void {
			void command(name, () => shell[name]()).catch(() => {});
		},
		selectMode: (mode: ShellMode) => command("selectMode", () => shell.selectMode(mode)),
		chooseAgain(): void {
			if (!closed) dispatch({ type: "choose-again" });
		},
		close(): void {
			if (closed) return;
			closed = true;
			clearTimeout(timer);
			ended.reject(new DesktopShellError("SHELL_CLOSED"));
			stopWatching();
			store.end(store.getSnapshot());
		},
	});
}

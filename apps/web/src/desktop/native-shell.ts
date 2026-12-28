import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import {
	type DesktopShell,
	DesktopShellError,
	type ShellDevice,
	type ShellHub,
	type ShellMode,
	type ShellState,
} from "./desktop-bridge.ts";

const HUBS: readonly unknown[] = [
	"off",
	"starting",
	"opening",
	"ready",
	"waiting",
	"failed",
] satisfies readonly ShellHub[];
const DEVICES: readonly unknown[] = [
	"none",
	"unconfirmed",
	"confirmed",
	"locked",
	"changed",
] satisfies readonly ShellDevice[];
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function isMode(value: unknown): value is ShellMode {
	return value === "hub" || value === "connect";
}
function isCode(value: unknown): value is string {
	return typeof value === "string" && CODE.test(value);
}

function shellState(answer: unknown): ShellState {
	if (
		answer !== null &&
		typeof answer === "object" &&
		!Array.isArray(answer) &&
		Object.keys(answer).length === 4
	) {
		const { mode, hub, code, device } = answer as Readonly<Record<string, unknown>>;
		if (
			(mode === null || isMode(mode)) &&
			HUBS.includes(hub) &&
			(code === null || isCode(code)) &&
			DEVICES.includes(device)
		)
			return Object.freeze({ mode, hub: hub as ShellHub, code, device: device as ShellDevice });
	}
	throw new DesktopShellError("SHELL_STATE_INVALID");
}

/** The native app rejects with its fixed code as the whole reason; anything else has none. */
async function call(command: string, args?: { readonly mode: ShellMode }): Promise<ShellState> {
	let answer: unknown;
	try {
		answer = await (args === undefined ? invoke(command) : invoke(command, args));
	} catch (reason) {
		throw new DesktopShellError(isCode(reason) ? reason : "SHELL_UNAVAILABLE");
	}
	return shellState(answer);
}

const shell: DesktopShell = Object.freeze({
	state: () => call("shell_state"),
	async selectMode(mode: ShellMode): Promise<ShellState> {
		if (!isMode(mode)) throw new DesktopShellError("SHELL_MODE_INVALID");
		const state = await call("shell_select_mode", { mode });
		if (state.mode !== mode) throw new DesktopShellError("SHELL_MODE_NOT_SAVED");
		return state;
	},
	retry: () => call("shell_retry"),
	openSetup: () => call("shell_open_setup"),
	openPairing: () => call("shell_open_pairing"),
	forget: () => call("shell_forget"),
	watch(changed: () => void): () => void {
		let watching = true;
		const tell = (): void => {
			if (watching) changed();
		};
		const channel = new Channel<unknown>(tell);
		// Without this command nothing is announced, and the page has to ask by itself.
		void invoke("shell_watch", { channel }).then(tell, () => {});
		return () => {
			watching = false;
		};
	},
});

/** The native app's side of this page, or null in a browser. */
export function nativeShell(): DesktopShell | null {
	return isTauri() ? shell : null;
}

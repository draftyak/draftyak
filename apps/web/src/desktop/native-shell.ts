import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DesktopShell, ShellMode, ShellState } from "./desktop-bridge.ts";

function isMode(value: unknown): value is ShellMode {
	return value === "hub" || value === "connect";
}

const HUB_PHASES: readonly unknown[] = ["off", "starting", "opening", "ready", "waiting", "failed"];
const DEVICE_STATES: readonly unknown[] = ["none", "unconfirmed", "confirmed", "locked", "changed"];

function isCode(value: unknown): boolean {
	return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
}

/** Checks the whole answer, of which the first screen needs only the mode. */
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
			HUB_PHASES.includes(hub) &&
			(code === null || isCode(code)) &&
			DEVICE_STATES.includes(device)
		) {
			return Object.freeze({ mode });
		}
	}
	throw new Error("Shell state unavailable");
}

const shell: DesktopShell = Object.freeze({
	async state(): Promise<ShellState> {
		return shellState(await invoke<unknown>("shell_state"));
	},
	async selectMode(mode: ShellMode): Promise<ShellState> {
		if (!isMode(mode)) throw new Error("Shell mode unavailable");
		const state = shellState(await invoke<unknown>("shell_select_mode", { mode }));
		if (state.mode !== mode) throw new Error("Shell choice unavailable");
		return state;
	},
});

/** The native app's side of this page, or null in a browser. Only this file calls Tauri. */
export function nativeShell(): DesktopShell | null {
	return isTauri() ? shell : null;
}

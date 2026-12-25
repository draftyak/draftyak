// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { nativeShell } from "../../src/desktop/native-shell.ts";

type Hook = (message: unknown) => unknown;

// The desktop app's isolation frame passes every native call of the page through this script.
function loadHook(): Hook {
	const frame: { __TAURI_ISOLATION_HOOK__?: Hook } = {};
	runInNewContext(
		readFileSync(new URL("../../../app/src-tauri/isolation/hook.js", import.meta.url), "utf8"),
		{ window: frame },
	);
	const hook = frame.__TAURI_ISOLATION_HOOK__;
	if (typeof hook !== "function") throw new Error("DYTEST no isolation hook");
	return hook;
}
const hook = loadHook();
const call = (cmd: string, payload: unknown) => ({ cmd, callback: 1, error: 2, payload });

afterEach(() => {
	vi.unstubAllGlobals();
});

it("passes on every call that the page itself makes", async () => {
	const passed: unknown[] = [];
	vi.stubGlobal("isTauri", true);
	vi.stubGlobal("window", {
		__TAURI_INTERNALS__: {
			async invoke(cmd: string, payload: { readonly mode?: string }) {
				const message = call(cmd, payload);
				expect(hook(message)).toBe(message);
				passed.push({ cmd, payload });
				return { mode: payload.mode ?? null, hub: "off", code: null, device: "none" };
			},
		},
	});
	const shell = nativeShell();
	await expect(shell?.state()).resolves.toEqual({ mode: null });
	await expect(shell?.selectMode("hub")).resolves.toEqual({ mode: "hub" });
	await expect(shell?.selectMode("connect")).resolves.toEqual({ mode: "connect" });
	expect(passed).toEqual([
		{ cmd: "shell_state", payload: {} },
		{ cmd: "shell_select_mode", payload: { mode: "hub" } },
		{ cmd: "shell_select_mode", payload: { mode: "connect" } },
	]);
});

it.each([call("shell_retry", {}), call("shell_watch", { channel: "__CHANNEL__:4294967295" })])(
	"passes on the call %j",
	(message) => {
		expect(hook(message)).toBe(message);
	},
);

it.each([
	call("plugin:app|version", {}),
	call("plugin:event|listen", { event: "DYTEST", target: { kind: "Any" }, handler: 3 }),
	call("plugin:event|emit", { event: "DYTEST" }),
	call("plugin:webview|create_webview_window", { options: { label: "main" } }),
	call("plugin:window|close", { label: "main" }),
	// Tauri's own permission layer never refuses this one.
	call("plugin:__TAURI_CHANNEL__|fetch", {}),
	call("plugin:shell_state", {}),
])("refuses the plugin command $cmd", (message) => {
	expect(() => hook(message)).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => hook({ ...message, payload: {} })).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => hook({ ...message, payload: { mode: "hub" } })).toThrow("SHELL_IPC_FORBIDDEN");
});

it.each([
	call("approve", {}),
	call("open_trusted", {}),
	call("Shell_State", {}),
	call("shell_state", { mode: "hub" }),
	call("shell_state", null),
	call("shell_state", []),
	call("shell_state", "hub"),
	{ cmd: "shell_state", callback: 1, error: 2 },
	call("shell_select_mode", {}),
	call("shell_select_mode", { mode: null }),
	call("shell_select_mode", { mode: "Hub" }),
	call("shell_select_mode", { mode: "approve" }),
	call("shell_select_mode", { mode: ["hub"] }),
	call("shell_select_mode", { mode: "hub", approved: true }),
	call("shell_select_mode", { value: "hub" }),
	call("shell_select_mode", ["hub"]),
	call("shell_retry", { mode: "hub" }),
	call("shell_retry", null),
	call("shell_watch", {}),
	call("shell_watch", { channel: 1 }),
	call("shell_watch", { channel: "1" }),
	call("shell_watch", { channel: "__CHANNEL__:" }),
	call("shell_watch", { channel: "__CHANNEL__:1\n" }),
	call("shell_watch", { channel: ["__CHANNEL__:1"] }),
	call("shell_watch", { channel: "__CHANNEL__:1", mode: "hub" }),
	null,
	"shell_state",
	["shell_state"],
	{},
])("refuses the foreign call %j", (message) => {
	expect(() => hook(message)).toThrow("SHELL_IPC_FORBIDDEN");
});

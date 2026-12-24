// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { nativeShell } from "../../src/desktop/native-shell.ts";

type Hook = (message: unknown) => unknown;

// The desktop app's isolation frame passes every native call of the page through this script. The
// frame sees the origins of the documents around it.
function loadHook(...ancestorOrigins: readonly string[]): Hook {
	const frame: {
		__TAURI_ISOLATION_HOOK__?: Hook;
		readonly location: { readonly ancestorOrigins: readonly string[] };
	} = { location: { ancestorOrigins } };
	runInNewContext(
		readFileSync(new URL("../../../app/src-tauri/isolation/hook.js", import.meta.url), "utf8"),
		{ window: frame },
	);
	const hook = frame.__TAURI_ISOLATION_HOOK__;
	if (typeof hook !== "function") throw new Error("DYTEST no isolation hook");
	return hook;
}
const hook = loadHook("https://tauri.localhost");
const approvalHook = loadHook("https://approval.localhost");
const call = (cmd: string, payload: unknown) => ({ cmd, callback: 1, error: 2, payload });
const ITEM = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
const PRESS = {
	serial: 3,
	action: "approve",
	typed: { pin: "123456" },
	checks: { NEW_RECIPIENT: true },
};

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

it("passes on the request for the next setup step", () => {
	const message = call("shell_open_setup", {});
	expect(hook(message)).toBe(message);
});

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

it("lets the main window ask for the review of one item", () => {
	const message = call("review_open", { kind: "send", id: ITEM });
	expect(hook(message)).toBe(message);
});

it.each([
	call("approve", {}),
	call("open_trusted", {}),
	call("review_open", {}),
	call("review_open", { kind: "send" }),
	call("review_open", { id: ITEM }),
	call("review_open", { kind: "admin", id: ITEM }),
	call("review_open", { kind: "send", id: ITEM, statement: "DYTEST" }),
	call("review_open", { kind: "send", id: [ITEM] }),
	call("review_open", { kind: "send", id: ITEM.toLowerCase() }),
	call("review_open", { kind: "send", id: `${ITEM}\n` }),
	call("review_open", { kind: "send", id: `../${ITEM}` }),
	call("review_open", { kind: "send", id: `8${ITEM.slice(1)}` }),
	call("review_open", { kind: "send", id: "" }),
	call("panel_press", PRESS),
	call("panel_close", { serial: 3 }),
	call("Shell_State", {}),
	call("shell_open_setup", { mode: "hub" }),
	call("shell_open_setup", { step: "pin" }),
	call("shell_open_setup", null),
	call("shell_open_setup", []),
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

it.each([["https://approval.localhost"], ["approval://localhost"]])(
	"lets the approval window at %s press and close, and nothing else",
	(origin) => {
		const own = loadHook(origin);
		for (const message of [
			call("panel_press", PRESS),
			call("panel_press", { serial: 0, action: "look", typed: {}, checks: {} }),
			call("panel_close", { serial: 3 }),
		]) {
			expect(own(message)).toBe(message);
		}
		for (const message of [
			call("review_open", { kind: "send", id: ITEM }),
			call("shell_state", {}),
			call("shell_select_mode", { mode: "hub" }),
			call("plugin:event|listen", { event: "DYTEST", target: { kind: "Any" }, handler: 3 }),
			call("plugin:__TAURI_CHANNEL__|fetch", {}),
		]) {
			expect(() => own(message)).toThrow("SHELL_IPC_FORBIDDEN");
		}
	},
);

it.each([
	[[]],
	[["https://tauri.localhost"]],
	[["tauri://localhost"]],
	[["https://quit.localhost"]],
	[["http://approval.localhost"]],
	[["https://approval.localhost.invalid"]],
	[["https://approval.localhost:8443"]],
	[["https://approval.localhost", "https://untrusted.invalid"]],
	[["https://untrusted.invalid", "https://approval.localhost"]],
])("refuses the approval window's commands inside %j", (origins) => {
	const other = loadHook(...origins);
	expect(() => other(call("panel_press", PRESS))).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => other(call("panel_close", { serial: 3 }))).toThrow("SHELL_IPC_FORBIDDEN");
});

const many = (count: number, value: unknown) =>
	Object.fromEntries(Array.from({ length: count }, (_, index) => [`name${index}`, value]));

it.each([
	call("panel_close", {}),
	call("panel_close", { serial: "3" }),
	call("panel_close", { serial: -1 }),
	call("panel_close", { serial: 1.5 }),
	call("panel_close", { serial: 2 ** 53 }),
	call("panel_close", { serial: null }),
	call("panel_close", { serial: 3, action: "approve" }),
	call("panel_close", [3]),
	call("panel_press", {}),
	call("panel_press", { ...PRESS, serial: "3" }),
	call("panel_press", { ...PRESS, serial: Number.NaN }),
	call("panel_press", { ...PRESS, action: "" }),
	call("panel_press", { ...PRESS, action: ["approve"] }),
	call("panel_press", { ...PRESS, action: "approve now" }),
	call("panel_press", { ...PRESS, action: "a".repeat(65) }),
	call("panel_press", { ...PRESS, typed: undefined }),
	call("panel_press", { ...PRESS, typed: null }),
	call("panel_press", { ...PRESS, typed: ["123456"] }),
	call("panel_press", { ...PRESS, typed: { pin: 123456 } }),
	call("panel_press", { ...PRESS, typed: { pin: { toString: "123456" } } }),
	call("panel_press", { ...PRESS, typed: { "": "123456" } }),
	call("panel_press", { ...PRESS, typed: { pin: "1".repeat(4097) } }),
	call("panel_press", { ...PRESS, typed: many(9, "1") }),
	call("panel_press", { ...PRESS, checks: { NEW_RECIPIENT: "true" } }),
	call("panel_press", { ...PRESS, checks: { "NEW RECIPIENT": true } }),
	call("panel_press", { ...PRESS, checks: many(65, true) }),
	call("panel_press", { ...PRESS, approved: true }),
	call("panel_press", { serial: 3, action: "approve", typed: {} }),
])("refuses the approval window's malformed call %j", (message) => {
	expect(() => approvalHook(message)).toThrow("SHELL_IPC_FORBIDDEN");
});

it("takes the most that a form can hold", () => {
	const message = call("panel_press", {
		...PRESS,
		typed: many(8, "1".repeat(4096)),
		checks: many(64, false),
	});
	expect(approvalHook(message)).toBe(message);
});

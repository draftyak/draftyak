// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Channel } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { nativeBridge } from "../../src/desktop/native-bridge.ts";
import { nativeShell } from "../../src/desktop/native-shell.ts";
import { nativeBackup } from "../../src/recovery/native-backup.ts";
import { id } from "../desktop/desktop-fixtures.ts";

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
const link = { host: "a.example", link: 1, message: "01JGDYTEST0000000000000001" };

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
	await expect(shell?.state()).resolves.toMatchObject({ mode: null });
	await expect(shell?.selectMode("hub")).resolves.toMatchObject({ mode: "hub" });
	await expect(shell?.selectMode("connect")).resolves.toMatchObject({ mode: "connect" });
	expect(passed).toEqual([
		{ cmd: "shell_state", payload: {} },
		{ cmd: "shell_select_mode", payload: { mode: "hub" } },
		{ cmd: "shell_select_mode", payload: { mode: "connect" } },
	]);
});

it("passes on every call that the page's bridge makes for the hub", async () => {
	const passed: string[] = [];
	vi.stubGlobal("isTauri", true);
	vi.stubGlobal("window", {
		__TAURI_INTERNALS__: {
			transformCallback: () => 4_294_967_295,
			async invoke(cmd: string, payload: Readonly<Record<string, unknown>>) {
				// Tauri names a channel by its number before the isolation frame sees the call.
				const named = Object.entries(payload).map(([name, value]) => [
					name,
					value instanceof Channel ? value.toJSON() : value,
				]);
				const message = call(cmd, Object.fromEntries(named));
				expect(hook(message)).toBe(message);
				passed.push(cmd);
				return cmd === "hub_request" ? [123, 125] : 0;
			},
		},
	});
	const bridge = nativeBridge();
	const { signal } = new AbortController();
	const body = new TextEncoder().encode("\u00e9".repeat(2048));
	const [message, before] = [id(3), `1700000000000.${id(4)}`];
	const none = { id: null, before: null, body: null };
	const save = "saveDraftRevision" as "putOwnerSettings";
	for (const request of [
		{ operation: "status", ...none },
		{ operation: "putOwnerSettings", ...none, body },
		{ operation: "pageMessages", id: message, before, body: null },
		{ operation: "pageMessages", id: message, before: id(4), body: null },
		{ operation: "pageMessages", id: message, before: "0", body: null },
		{ operation: "pageMessages", id: message, before: "999999999999999", body: null },
		{ operation: save, id: message, before: null, body: new Uint8Array(1_048_576).fill(32) },
	] as const)
		expect((await bridge?.request(request, signal))?.status).toBe(200);
	for (const after of [null, "", "c".repeat(512), "\u0000\n~"])
		await bridge?.subscribe(after, signal, () => {});
	const stopped = new AbortController();
	const stream = bridge?.subscribe(null, stopped.signal, () => {});
	stopped.abort();
	await stream;
	expect(new Set(passed)).toEqual(new Set(["hub_request", "hub_events", "hub_events_stop"]));
});

it("passes on every call for a backup, which says nothing about the backup", async () => {
	const passed: string[] = [];
	vi.stubGlobal("isTauri", true);
	vi.stubGlobal("window", {
		__TAURI_INTERNALS__: {
			transformCallback: () => 7,
			async invoke(cmd: string, payload: Readonly<Record<string, unknown>>) {
				const { channel } = payload;
				const message = call(
					cmd,
					channel instanceof Channel ? { channel: channel.toJSON() } : payload,
				);
				expect(hook(message)).toBe(message);
				passed.push(cmd);
				return { step: "idle", percent: null, silent: false, code: null, last: null };
			},
		},
	});
	const backup = nativeBackup();
	backup?.watch(() => {});
	await backup?.state();
	await backup?.start();
	await backup?.choose();
	await backup?.stop();
	expect(passed).toEqual([
		"backup_watch",
		"backup_state",
		"backup_start",
		"backup_choose",
		"backup_stop",
	]);
	for (const cmd of passed)
		for (const more of [{ path: "DYTEST" }, { channel: "__CHANNEL__:7", id: ITEM }, null])
			expect(() => hook(call(cmd, more)), cmd).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => hook(call("backup_watch", {}))).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => hook(call("backup_start", { channel: "__CHANNEL__:7" }))).toThrow(
		"SHELL_IPC_FORBIDDEN",
	);
});

it("refuses hub calls in any other form", () => {
	const channel = "__CHANNEL__:3";
	const request = { operation: "status", id: null, before: null, body: null };
	const { body: _, ...short } = request;
	for (const [cmd, payload] of [
		["hub_events", {}],
		["hub_events", { after: null }],
		["hub_events", { channel }],
		["hub_events", { after: null, channel, address: "127.0.0.1:1" }],
		["hub_events", { after: "c".repeat(513), channel }],
		["hub_events", { after: "\u00e9", channel }],
		["hub_events", { after: null, channel: "__CHANNEL__:" }],
		["hub_events", { after: null, channel: `${channel}\n` }],
		["hub_events", { after: null, channel: { id: 3 } }],
		["hub_events_stop", { channel }],
		["hub_request", {}],
		["hub_request", short],
		["hub_request", { ...request, headers: {} }],
		["hub_request", { ...request, operation: "/device/v1/admin" }],
		["hub_request", { ...request, operation: ["status"] }],
		["hub_request", { ...request, id: "1" }],
		["hub_request", { ...request, before: "older" }],
		["hub_request", { ...request, before: "-1" }],
		["hub_request", { ...request, before: "1000000000000000" }],
		["hub_request", { ...request, before: `${ITEM}&limit=1000` }],
		["hub_request", { ...request, body: "x".repeat(4097) }],
		["hub_request", { ...request, operation: "discardDraft", body: "x".repeat(4097) }],
		["hub_request", { ...request, operation: "saveDraftRevision", body: "x".repeat(1_048_577) }],
		["hub_request", { ...request, body: {} }],
	] as const)
		expect(() => hook(call(cmd, payload)), JSON.stringify([cmd, payload])).toThrow(
			"SHELL_IPC_FORBIDDEN",
		);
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

it("passes on the request to bring a hub back, which names no file and no code", () => {
	const message = call("shell_open_restore", {});
	expect(hook(message)).toBe(message);
	for (const said of [{ file: "DYTEST" }, { code: "DYTEST" }, { pin: "DYTEST" }])
		expect(() => hook(call("shell_open_restore", said))).toThrow("SHELL_IPC_FORBIDDEN");
});

it("passes on the main window's request for the pairing, which says nothing else", () => {
	const message = call("shell_open_pairing", {});
	expect(hook(message)).toBe(message);
	expect(() => hook(call("shell_open_pairing", { code: "DYTEST" }))).toThrow("SHELL_IPC_FORBIDDEN");
});

const adminId = (last: string) => `01JAZ3W3B6Q8M2V0G5T9K4X7R${last}`;

it.each([
	call("admin_open", { kind: "data.backup", ids: [] }),
	call("admin_open", { kind: "account.disconnect", ids: [adminId("C")] }),
	call("admin_open", { kind: "plugin.install", ids: [adminId("C"), adminId("D")] }),
	call("admin_open", { kind: "pair-confirm", ids: [adminId("C")], preset: "desktop" }),
])("lets the page name an operation: %j", (message) => {
	expect(hook(message)).toBe(message);
});

it.each([
	call("open_link", link),
	call("open_link", { ...link, host: "xn--bcher-kva.example", link: 0xffffffff }),
	call("open_link", { ...link, host: "[2001:db8::1]" }),
	call("shell_forget", {}),
	call("device_removal_open", { id: ITEM }),
])("passes on %j", (message) => {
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
	call("admin_open", {}),
	call("admin_open", { kind: "data.backup" }),
	call("admin_open", { ids: [] }),
	call("admin_open", { kind: 1, ids: [] }),
	call("admin_open", { kind: "a".repeat(65), ids: [] }),
	call("admin_open", { kind: "data.backup", ids: "" }),
	call("admin_open", { kind: "data.backup", ids: { length: 0 } }),
	call("admin_open", { kind: "account.disconnect", ids: [adminId("U")] }),
	call("admin_open", { kind: "account.disconnect", ids: [`${adminId("C")}\n`] }),
	call("admin_open", { kind: "account.disconnect", ids: [[adminId("C")]] }),
	call("admin_open", {
		kind: "account.disconnect",
		ids: [adminId("C"), adminId("D"), adminId("E")],
	}),
	call("admin_open", { kind: "pair-confirm", ids: [adminId("C")], preset: "admin" }),
	call("admin_open", { kind: "pair-confirm", ids: [adminId("C")], preset: undefined }),
	call("admin_open", { kind: "pair-confirm", ids: [adminId("C")], address: "127.0.0.1:1" }),
	call("approve", {}),
	call("device_removal_open", {}),
	call("device_removal_open", { ids: [ITEM] }),
	call("device_removal_open", { id: [ITEM] }),
	call("device_removal_open", { id: ITEM.toLowerCase() }),
	call("device_removal_open", { id: `${ITEM}\n` }),
	call("device_removal_open", { id: `../${ITEM}` }),
	call("device_removal_open", { id: "" }),
	call("device_removal_open", { id: ITEM, name: "DYTEST" }),
	call("device_removal_open", { id: ITEM, pin: "123456" }),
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
	call("shell_forget", { confirmed: true }),
	call("open_link", {}),
	call("open_link", { host: link.host, message: link.message }),
	call("open_link", { ...link, address: "https://a.example/" }),
	...["", "https://a.example/", "a.example/b", "a@a.example", "A.example", ["a.example"], null].map(
		(host) => call("open_link", { ...link, host }),
	),
	...[0, -1, 1.5, 2 ** 32, "1", null].map((number) => call("open_link", { ...link, link: number })),
	...["", "https://a.example/", "01jgdytest0000000000000001", 1].map((message) =>
		call("open_link", { ...link, message }),
	),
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

it("opens the form for Slack's tokens by the connection alone", () => {
	const message = call("slack_tokens_open", { flow: ITEM });
	expect(hook(message)).toBe(message);
	expect(() => approvalHook(message)).toThrow("SHELL_IPC_FORBIDDEN");
	for (const payload of [
		{},
		{ flow: null },
		{ flow: `${ITEM}\n` },
		{ flow: [ITEM] },
		{ flow: ITEM, userToken: "xoxp-DYTEST" },
	])
		expect(() => hook(call("slack_tokens_open", payload))).toThrow("SHELL_IPC_FORBIDDEN");
});

it("takes a key at its own limit, and no other text of that length", () => {
	const pressed = (typed: object) => call("panel_press", { ...PRESS, typed });
	const longest = pressed({ key: "k".repeat(8192), pin: "123456" });
	expect(approvalHook(longest)).toBe(longest);
	for (const typed of [
		{ key: "k".repeat(8193) },
		{ key: ["k"] },
		{ Key: "k".repeat(4097) },
		{ "app-token": "k".repeat(4097) },
	])
		expect(() => approvalHook(pressed(typed))).toThrow("SHELL_IPC_FORBIDDEN");
	expect(() => hook(longest)).toThrow("SHELL_IPC_FORBIDDEN");
	const request = { operation: "status", id: null, before: null, key: "k" };
	expect(() => hook(call("hub_request", request))).toThrow("SHELL_IPC_FORBIDDEN");
});

it("takes the most that a form can hold", () => {
	const message = call("panel_press", {
		...PRESS,
		typed: many(8, "1".repeat(4096)),
		checks: many(64, false),
	});
	expect(approvalHook(message)).toBe(message);
});

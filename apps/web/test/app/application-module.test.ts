import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type MountApplicationOptions,
	type MountedApplication,
	mountApplication,
} from "../../src/app/mount-application.tsx";
import type { KnownPage } from "../../src/desktop/desktop-bridge.ts";
import { createDesktopPlatform, DESKTOP_API_ORIGIN } from "../../src/desktop/desktop-platform.ts";
import { aiModes } from "../../src/features/ai-mode-store.ts";
import type { AiModeSlots } from "../../src/features/ai-modes.ts";
import {
	AI_CREDENTIAL_OPERATIONS,
	type AiCredentialOperation,
	type AiModuleHost,
	type AiModuleLoader,
} from "../../src/features/ai-module.ts";
import type { SpaPlatform } from "../../src/platform/spa-platform.ts";
import { type FakeBridge, fakeBridge, reply } from "../desktop/desktop-fixtures.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

const INSTANCE = "00000000000000000000000011";
const OTHER = "00000000000000000000000012";
const STATE = `/api/v1/ai/instances/${INSTANCE}/state`;
const MODE = "dytest-mode";
const slots: AiModeSlots = {
	provider: { mode: MODE, component: () => null },
	billing: { mode: MODE, label: "DYTEST", component: () => null },
};
const signal = (): AbortSignal => new AbortController().signal;
const turns = (): Promise<void> =>
	act(async () => {
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((done) => setImmediate(done));
	});

let application: MountedApplication | undefined;
let requests: string[];
const platform = (): SpaPlatform => ({
	async fetch(request) {
		requests.push(`${request.method} ${new URL(request.url).pathname}`);
		return new Response('{"dytest":"DYTEST state"}', {
			headers: { "content-type": "application/json" },
		});
	},
	events: (_request, stop) =>
		new Promise((resolve) => stop.addEventListener("abort", () => resolve())),
	async close() {},
});

async function open(options: Partial<MountApplicationOptions>): Promise<void> {
	const element = document.createElement("div");
	document.body.append(element);
	await act(async () => {
		application = mountApplication(element, {
			platform: platform(),
			baseUrl: new URL("https://dytest-hub.example.invalid/"),
			...options,
		});
	});
	await turns();
}
const close = (): Promise<void> => act(async () => application?.close());
function lent(adapter: { mock: { calls: [AiModuleHost][] } }): AiModuleHost {
	const host = adapter.mock.calls[0]?.[0];
	if (host === undefined) throw new Error("DYTEST expected the module's call");
	return host;
}

/** The application as the desktop app's page mounts it, over a scripted native bridge. */
async function openInDesktop(): Promise<{ bridge: FakeBridge; host: AiModuleHost }> {
	const bridge = fakeBridge(() => reply({ dytest: "DYTEST state" }));
	const adapter = vi.fn((_: AiModuleHost) => slots);
	await open({
		platform: createDesktopPlatform(bridge),
		baseUrl: new URL(DESKTOP_API_ORIGIN),
		load: async () => ({ default: adapter }),
	});
	return { bridge, host: lent(adapter) };
}

beforeEach(() => {
	requests = [];
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
	await close();
	application = undefined;
	document.body.replaceChildren();
	window.history.replaceState(null, "", window.location.pathname);
	vi.unstubAllGlobals();
});

describe("the application's optional module", () => {
	it("is asked for once, and the application doesn't wait for it", async () => {
		const loaded = Promise.withResolvers<Awaited<ReturnType<AiModuleLoader>>>();
		const load = vi.fn(() => loaded.promise);
		const adapter = vi.fn((_: AiModuleHost) => slots);
		await open({ load });
		screen.getByRole("region", { name: "Inbox workspace" });
		expect(aiModes.getSnapshot()).toEqual({ added: [], module: "loading" });
		await act(async () => loaded.resolve({ default: adapter }));
		expect(aiModes.getSnapshot()).toEqual({ added: [slots], module: "loaded" });
		expect(load).toHaveBeenCalledOnce();
		await close();
		expect(aiModes.getSnapshot()).toEqual({ added: [], module: "none" });
	});

	it("reads an instance's state through the platform, and approves nothing in a browser", async () => {
		const adapter = vi.fn((_: AiModuleHost) => slots);
		await open({ load: async () => ({ default: adapter }) });
		const host = lent(adapter);
		expect([host.approvals, host.openLink]).toEqual([null, null]);
		expect(requests).not.toContain(`GET ${STATE}`);
		await expect(host.readState(INSTANCE, signal())).resolves.toEqual({ dytest: "DYTEST state" });
		expect(requests.filter((line) => line.endsWith("/state"))).toEqual([`GET ${STATE}`]);
	});

	it("gives the desktop app names and ids only, until the application ends", async () => {
		const { bridge, host } = await openInDesktop();
		await expect(host.readState(INSTANCE, signal())).resolves.toEqual({ dytest: "DYTEST state" });
		expect(bridge.calls.map(({ call }) => call)).toContainEqual({
			operation: "getAiInstanceState",
			id: INSTANCE,
			before: null,
			body: null,
		});
		const reviews = AI_CREDENTIAL_OPERATIONS.map((kind) => ({ kind, ids: [INSTANCE] }));
		for (const kind of AI_CREDENTIAL_OPERATIONS)
			await expect(host.approvals?.adminOpen(kind, [INSTANCE])).resolves.toBe("opened");
		await host.openLink?.("manage-usage");
		expect([bridge.reviews, bridge.pages]).toEqual([reviews, ["manage-usage"]]);
		await close();
		await expect(host.approvals?.adminOpen("ai.credential-connect", [INSTANCE])).rejects.toThrow();
		await expect(host.openLink?.("manage-usage")).rejects.toThrow();
		expect([bridge.reviews, bridge.pages]).toEqual([reviews, ["manage-usage"]]);
	});

	it("passes on no other operation and no address", async () => {
		const { bridge, host } = await openInDesktop();
		const others: readonly [kind: string, ...ids: string[]][] = [
			["plugin.install", INSTANCE, OTHER],
			["account.connect", INSTANCE],
			["send", INSTANCE],
			["ai.credential-connect", INSTANCE, OTHER],
			["ai.credential-connect", "https://dytest.example.invalid/"],
		];
		for (const [kind, ...ids] of others)
			await expect(
				host.approvals?.adminOpen(kind as AiCredentialOperation, ids as unknown as [string]),
			).rejects.toThrow();
		for (const page of ["https://dytest.example.invalid/", "javascript:alert(1)", "dytest-page"])
			await expect(host.openLink?.(page as KnownPage)).rejects.toThrow();
		expect([bridge.reviews, bridge.pages]).toEqual([[], []]);
	});

	it("isn't needed: without it, or if it can't be loaded, the application works", async () => {
		await open({});
		screen.getByRole("region", { name: "Inbox workspace" });
		expect(aiModes.getSnapshot().module).toBe("none");
		await close();
		await open({ load: () => Promise.reject(new Error("DYTEST-CANARY")) });
		screen.getByRole("region", { name: "Inbox workspace" });
		expect(aiModes.getSnapshot()).toEqual({ added: [], module: "failed" });
		expect(document.body.textContent).not.toContain("CANARY");
	});
});

import { EventFrame } from "@draftyak/protocol/device-api";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MountedApplication, mountApplication } from "../../src/app/mount-application.tsx";
import type { AiModuleHost, AiModuleLoader } from "../../src/features/ai-module.ts";
import type { ProviderCalls } from "../../src/features/ai-routing/provider-port.ts";
import { id, type ScriptedProviders, scriptedProviders } from "./scripted-providers.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	// The router resets the scroll position after a change of view, which jsdom only reports.
	window.scrollTo = () => {};
});

const ACCOUNTS = "/api/v1/accounts";
const UNAVAILABLE = "AI providers aren't available in this version of DraftYak.";
const ADD_CLOUD = "Add a provider: Messages API";
const FIRST = "first (Gmail, mailbox1@example.test)";

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function record(value: number, alias: string) {
	return {
		account: {
			channel: "email",
			id: id(value),
			userId: id(800),
			alias,
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 0,
			pluginInstanceId: id(801),
			address: `mailbox${value}@example.test`,
		},
		generation: 1,
	};
}

interface Mounted {
	readonly application: MountedApplication;
	readonly accountReads: () => number;
	sendEvent(kind?: string): void;
	failing: boolean;
}
const open: { close(): Promise<void> }[] = [];

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 6; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}

async function mount(
	{ openReview, ...providerCalls }: Partial<ProviderCalls> = {},
	hash = "#/providers",
	load?: AiModuleLoader,
): Promise<Mounted> {
	window.location.hash = hash;
	const element = document.createElement("div");
	document.body.append(element);
	let reads = 0;
	let cursor = 0;
	let receiveFrame = (_frame: EventFrame): void => {};
	let application!: MountedApplication;
	const mounted: Mounted = {
		get application() {
			return application;
		},
		accountReads: () => reads,
		failing: false,
		sendEvent(kind = "accounts.changed") {
			cursor++;
			receiveFrame(
				EventFrame.parse({
					type: "event",
					cursor: `DYTEST-${cursor}`,
					kind,
					ids: [id(1)],
				}),
			);
		},
	};
	act(() => {
		application = mountApplication(element, {
			baseUrl: new URL("https://dytest-hub.example.invalid/"),
			providerCalls,
			...(load && { load }),
			platform: {
				...(openReview && { openReview }),
				async fetch(request) {
					const { pathname } = new URL(request.url);
					if (mounted.failing) return json({ code: "UNAVAILABLE" }, 503);
					if (pathname === "/api/v1/settings")
						return json({
							zone: "UTC",
							workingHours: { days: ["mon"], start: "09:00", end: "17:00" },
						});
					if (pathname !== ACCOUNTS) return json({ code: "NOT_FOUND" }, 404);
					reads++;
					return json({ accounts: [record(1, "first"), record(2, "second")], nextId: null });
				},
				events(_request, signal, receive) {
					receiveFrame = receive;
					receive(EventFrame.parse({ type: "ready", cursor: `DYTEST-${cursor}` }));
					return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
				},
				async close() {},
			},
		});
	});
	open.push({
		async close() {
			await act(async () => application.close());
			element.remove();
		},
	});
	await settle();
	return mounted;
}

const press = async (name: string | RegExp): Promise<void> => {
	fireEvent.click(screen.getByRole("button", { name }));
	await settle();
};
const visit = (name: string): Promise<void> => press(name);
/** Presses it by keyboard. The button goes away then, but the focus stays in the view. */
async function tryAgain(): Promise<void> {
	screen.getByRole("button", { name: "Try again" }).focus();
	await press("Try again");
	expect(document.activeElement?.className).toBe("application__providers");
}
const section = (name: string): HTMLElement => screen.getByRole("region", { name });

async function fill(name: string): Promise<void> {
	fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: name } });
	fireEvent.change(screen.getByRole("textbox", { name: /^Model/ }), {
		target: { value: "dytest-model" },
	});
	fireEvent.click(screen.getByRole("radio", { name: /^No\./ }));
	await press(/^Add it/);
}

async function add(name: string): Promise<void> {
	await press(ADD_CLOUD);
	await fill(name);
}

async function allow(hub: ScriptedProviders, name: string): Promise<void> {
	await press(`Allow ${name} for first`);
	fireEvent.click(screen.getByRole("checkbox"));
	await press("Continue in the approval window");
	hub.confirm();
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
	for (const mounted of open.splice(0)) await mounted.close();
	window.history.replaceState(null, "", window.location.pathname);
	vi.unstubAllGlobals();
});

describe("the providers in the mounted application", () => {
	it("aren't available while the hub has no list of them", async () => {
		const { accountReads } = await mount({ listAiInstances: undefined });
		expect(section("AI providers").textContent).toContain(UNAVAILABLE);
		expect(within(section("AI providers")).queryByRole("button")).toBeNull();
		const before = accountReads();
		await act(async () => window.dispatchEvent(new Event("focus")));
		await settle();
		expect(accountReads()).toBe(before);
	});

	it("are read only once their view is shown, and then with every event", async () => {
		const { calls } = scriptedProviders();
		const list = vi.spyOn(calls, "listAiInstances");
		const { sendEvent } = await mount(calls, "#/settings");
		act(sendEvent);
		await settle();
		expect(list).not.toHaveBeenCalled();
		await visit("AI providers");
		expect(window.location.hash).toBe("#/providers");
		expect(screen.getByText("No AI provider is set up.")).toBeTruthy();
		// The screen names every account itself.
		expect(screen.queryByRole("list", { name: "Accounts on this page" })).toBeNull();
		expect(list).toHaveBeenCalledOnce();
		act(sendEvent);
		await settle();
		expect(list).toHaveBeenCalledTimes(2);
		await visit("Inbox");
		await visit("AI providers");
		expect(list).toHaveBeenCalledTimes(3);
	});

	it("are shown as another device left them once the hub says that a permission changed", async () => {
		const hub = scriptedProviders();
		const { sendEvent } = await mount(hub.calls);
		await add("DYTEST cloud");
		const ids = [id(1), id(901)] as const;
		const announced = async (): Promise<string | null> => {
			act(() => sendEvent("policies.changed"));
			await settle();
			return section(FIRST).textContent;
		};
		await hub.calls.openReview(
			{ kind: "policy.routing-loosen", ids },
			new AbortController().signal,
		);
		hub.confirm();
		expect(await announced()).toContain("this computer, DYTEST cloud on the internet");
		await hub.calls.chooseAccountProvider(...ids, 0);
		expect(await announced()).toContain("DYTEST cloud drafts for this account.");
		await hub.calls.withdrawProvider(...ids);
		expect(await announced()).toContain("this computer only");
		hub.remove("DYTEST cloud");
		await announced();
		expect(section("AI providers").textContent).toContain("DYTEST cloud was removed.");
	});

	it("are read once more when the window comes back during a read", async () => {
		const { calls } = scriptedProviders();
		const list = vi.spyOn(calls, "listAiInstances");
		await mount(calls);
		list.mockClear();
		await act(async () => {
			for (let turn = 0; turn < 3; turn++) window.dispatchEvent(new Event("focus"));
		});
		await settle();
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("go from new to allowed, chosen, stopped and removed", async () => {
		const hub = scriptedProviders();
		await mount(hub.calls);
		await add("DYTEST cloud");
		expect(section("AI providers").textContent).toContain("DYTEST cloud was added");
		expect(hub.reviews).toEqual([{ kind: "tool.secret-set", ids: [id(901)] }]);
		await allow(hub, "DYTEST cloud");
		expect(hub.reviews.at(-1)).toEqual({ kind: "policy.routing-loosen", ids: [id(1), id(901)] });
		expect(section(FIRST).textContent).toContain("this computer only");
		// The approval window closes and gives the focus back to the page.
		await act(async () => window.dispatchEvent(new Event("focus")));
		await settle();
		expect(section(FIRST).textContent).toContain("this computer, DYTEST cloud on the internet");
		await press("Draft with DYTEST cloud for first");
		expect(section(FIRST).textContent).toContain("DYTEST cloud drafts for this account.");
		await press("Stop allowing DYTEST cloud for first");
		expect(section(FIRST).textContent).toContain(
			"No AI provider drafts for this account, because the one you chose isn't allowed for it now.",
		);
		await press("Remove DYTEST cloud");
		await press("Remove DYTEST cloud now");
		expect(section("AI providers").textContent).toContain("DYTEST cloud was removed.");
		expect(section("AI providers").textContent).not.toContain("DYTEST cloud was added");
		expect(screen.getByText("No AI provider is set up.")).toBeTruthy();
	});

	it("tell what the hub couldn't confirm about a removal, also after the owner was elsewhere", async () => {
		const { calls } = scriptedProviders();
		const { removeAiInstance } = calls;
		const answered = Promise.withResolvers<void>();
		calls.removeAiInstance = async (instanceId) => {
			await answered.promise;
			return removeAiInstance(instanceId);
		};
		await mount(calls);
		await add("DYTEST cloud");
		await press("Remove DYTEST cloud");
		await press("Remove DYTEST cloud now");
		await visit("Inbox");
		answered.resolve();
		await settle();
		await visit("AI providers");
		const text =
			"DYTEST cloud was removed. The hub couldn't confirm that everything ended at the provider " +
			"(DYTEST_SESSION_OPEN). Check your account there.";
		expect(section("AI providers").textContent).toContain(text);
		await press("Hide this note");
		await visit("Inbox");
		await visit("AI providers");
		expect(section("AI providers").textContent).not.toContain("was removed");
	});

	it("say that a provider is gone when a change comes too late", async () => {
		const hub = scriptedProviders();
		await mount(hub.calls);
		await add("DYTEST cloud");
		await press("Change DYTEST cloud");
		fireEvent.change(screen.getByRole("textbox", { name: /^Model/ }), {
			target: { value: "dytest-other" },
		});
		hub.remove("DYTEST cloud");
		screen.getByRole("button", { name: "Save" }).focus();
		await press("Save");
		expect(document.activeElement?.textContent).toBe("DYTEST cloud was removed.");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("take the optional module's provider from new to allowed and chosen", async () => {
		const hub = scriptedProviders();
		const request = { plugin: "dytest-ai", mode: "dytest-plan" };
		let host: AiModuleHost | undefined;
		await mount(hub.calls, "#/providers", async () => ({
			default(lent) {
				host = lent;
				const { mode } = request;
				return {
					provider: { mode, component: ({ instanceId }) => `DYTEST sign-in of ${instanceId}` },
					billing: { mode, label: "DYTEST plan", component: () => null },
					plugin: { id: request.plugin, label: "DYTEST plan", profiles: ["responses-plan-v1"] },
				};
			},
		}));
		let shown: boolean | undefined;
		act(() => {
			shown = host?.openAddProvider(request);
		});
		expect(shown).toBe(true);
		expect(screen.getByRole("dialog", { name: "Add a provider: DYTEST plan" })).toBeTruthy();
		await fill("DYTEST plan");
		expect(section("AI providers").textContent).toContain(`DYTEST sign-in of ${id(901)}`);
		// It has no key, so nothing asked for one.
		expect(hub.reviews).toEqual([]);
		await allow(hub, "DYTEST plan");
		await act(async () => window.dispatchEvent(new Event("focus")));
		await settle();
		await press("Draft with DYTEST plan for first");
		expect(section(FIRST).textContent).toContain("DYTEST plan drafts for this account.");
		expect(hub.reviews).toEqual([{ kind: "policy.routing-loosen", ids: [id(1), id(901)] }]);
	});

	it("say so where a provider needs a module that didn't load, and don't let it be allowed", async () => {
		const hub = scriptedProviders();
		await hub.calls.createAiInstance({
			name: "DYTEST plan",
			pluginId: "dytest-ai",
			profile: "responses-plan-v1",
			model: "dytest-model",
			training: "no-train",
			server: null,
		});
		await mount(hub.calls, "#/providers", () => Promise.reject(new Error("DYTEST")));
		expect(section("AI providers").textContent).toContain(
			"DraftYak couldn't load this provider's settings, so you can't see or change them here.",
		);
		expect(section(FIRST).textContent).toContain(
			"Not allowed. You can't allow this kind of provider on this page",
		);
		expect(screen.queryByRole("button", { name: /^(?:Allow|Change) DYTEST plan/ })).toBeNull();
	});

	it("ask again when the hub's facts aren't those that the owner saw", async () => {
		const hub = scriptedProviders();
		await mount(hub.calls);
		await add("DYTEST cloud");
		await press("Allow DYTEST cloud for first");
		fireEvent.click(screen.getByRole("checkbox"));
		hub.changeModel("DYTEST cloud", "dytest-other");
		await press("Continue in the approval window");
		expect(hub.reviews.map(({ kind }) => kind)).toEqual(["tool.secret-set"]);
		expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
		expect(screen.getByRole("dialog").textContent).toContain(
			"DYTEST cloud or this account has changed since you opened this.",
		);
		fireEvent.click(screen.getByRole("checkbox"));
		await press("Continue in the approval window");
		expect(hub.reviews.at(-1)?.kind).toBe("policy.routing-loosen");
	});

	it("stay on the screen while the hub fails, and are read again after that", async () => {
		const hub = scriptedProviders();
		const mounted = await mount(hub.calls);
		await add("DYTEST cloud");
		mounted.failing = true;
		act(mounted.sendEvent);
		await settle();
		expect(screen.getByText(/^Your AI providers couldn't be read again/)).toBeTruthy();
		expect(section(FIRST).textContent).toContain("DYTEST cloud, on the internet");
		mounted.failing = false;
		await tryAgain();
		expect(screen.queryByText(/^Your AI providers couldn't be read again/)).toBeNull();
	});

	it("say so when they can't be read at first", async () => {
		const { calls } = scriptedProviders();
		const list = vi.spyOn(calls, "listAiInstances");
		list.mockRejectedValue(new Error("DYTEST private detail"));
		await mount(calls);
		const { textContent } = section("AI providers");
		expect(textContent).toContain("Your AI providers couldn't be read.");
		expect(document.body.textContent).not.toContain("DYTEST private detail");
		await tryAgain();
		expect(section("AI providers").textContent).toBe(textContent);
		list.mockRestore();
		await tryAgain();
		expect(screen.getByText("No AI provider is set up.")).toBeTruthy();
	});

	it("take no key as long as the application doesn't say that it can ask for one", async () => {
		const { takesKeys: _, ...calls } = scriptedProviders().calls;
		await calls.createAiInstance({
			name: "DYTEST cloud",
			pluginId: "ai-messages-api",
			profile: "messages-api-v1",
			model: "dytest-model",
			training: "no-train",
			server: null,
		});
		await mount(calls);
		const names = screen.getAllByRole("button").map(({ textContent }) => textContent);
		expect(names).toContain("Allow DYTEST cloud for first");
		expect(names.filter((name) => /^(?:Enter the key|Add a provider)/.test(name ?? ""))).toEqual([
			"Add a provider: Chat Completions API",
		]);
	});

	it("offer a browser no step that only the desktop app can finish", async () => {
		const { openReview: _, ...browser } = scriptedProviders().calls;
		await mount(browser);
		expect(document.body.textContent).toContain(
			"This page is open without the approval window of the DraftYak desktop app.",
		);
		expect(document.body.textContent).not.toContain("isn't available in this version");
		const names = screen.getAllByRole("button").map(({ textContent }) => textContent);
		expect(names.filter((name) => name?.startsWith("Add a provider"))).toEqual([
			"Add a provider: Chat Completions API",
		]);
	});
});

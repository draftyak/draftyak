import { EventFrame } from "@draftyak/protocol/device-api";
import { act, fireEvent, screen } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationViewProps } from "../../src/app/Application.tsx";
import { type MountedApplication, mountApplication } from "../../src/app/mount-application.tsx";
import type { SpaPlatform } from "../../src/platform/spa-platform.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

// A view of its own in the place of the settings shows what every view is given.
const seen: ApplicationViewProps[] = [];
const refreshes: AbortSignal[] = [];
let refresh: () => Promise<void> = async () => {};
vi.mock("../../src/settings/SettingsView.tsx", () => ({
	SettingsView(props: ApplicationViewProps) {
		const { onRefresh } = props;
		useEffect(
			() =>
				onRefresh((signal) => {
					refreshes.push(signal);
					return refresh();
				}),
			[onRefresh],
		);
		seen.push(props);
		return createElement("p", null, "DYTEST view");
	},
}));

const id = (value: number): string => String(value).padStart(26, "0");
let send: (frame: unknown) => void;
let endStream: () => void;
let application: MountedApplication;
const element = document.createElement("div");

function json(value: unknown): Response {
	return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

const platform: SpaPlatform = {
	async fetch(request) {
		if (new URL(request.url).pathname !== "/api/v1/accounts")
			return json({ zone: "UTC", workingHours: { days: ["mon"], start: "09:00", end: "17:00" } });
		const account = {
			channel: "email",
			id: id(1),
			userId: id(800),
			alias: "first",
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 0,
			pluginInstanceId: id(801),
			address: "mailbox1@example.test",
		};
		return json({ accounts: [{ account, generation: 4 }], nextId: null });
	},
	events(_request, _signal, receive) {
		send = (frame) => receive(EventFrame.parse(frame));
		return new Promise((resolve) => {
			endStream = resolve;
		});
	},
	async close() {},
};

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	seen.length = 0;
	refreshes.length = 0;
	refresh = async () => {};
	window.location.hash = "#/settings";
	document.body.append(element);
	act(() => {
		application = mountApplication(element, {
			platform,
			baseUrl: new URL("https://dytest-hub.example.invalid/"),
		});
	});
	await settle();
});
afterEach(async () => {
	await act(async () => {
		const closing = application.close();
		endStream();
		await closing;
	});
	element.remove();
	vi.unstubAllGlobals();
});

describe("what a view is given", () => {
	it("gets the same client and controller and the account the owner chose", async () => {
		const first = seen.at(-1);
		expect(Object.keys(first ?? {}).sort()).toEqual([
			"account",
			"client",
			"controller",
			"onRefresh",
		]);
		expect(first?.account).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "first Email" }));
		const chosen = seen.at(-1);
		expect(chosen?.account).toMatchObject({
			account: { id: id(1), alias: "first" },
			generation: 4,
		});
		expect(chosen?.client).toBe(first?.client);
		expect(chosen?.controller).toBe(first?.controller);
		expect(chosen?.onRefresh).toBe(first?.onRefresh);
		await expect(chosen?.client.pageAccounts()).resolves.toMatchObject({ nextId: null });
	});

	it("reloads a view's own data with the refresh and waits for it", async () => {
		const loaded = Promise.withResolvers<void>();
		refresh = () => loaded.promise;
		act(() => send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(refreshes).toHaveLength(1);
		expect(screen.getByText("Refreshing data.")).toBeTruthy();
		loaded.resolve();
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
	});

	it("reports a view's failed reload like any other and tries it again", async () => {
		refresh = async () => {
			throw new Error("DYTEST private view failure");
		};
		act(() => send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Live update refresh unavailable.")).toBeTruthy();
		expect(document.body.textContent).not.toContain("DYTEST private");
		refresh = async () => {};
		fireEvent.click(screen.getByRole("button", { name: "Retry updates" }));
		await settle();
		expect(refreshes).toHaveLength(2);
		expect(screen.getByText("Live updates current.")).toBeTruthy();
	});

	it("forgets the reload of a view that is gone and cancels an open one on close", async () => {
		fireEvent.click(screen.getByRole("button", { name: "Inbox" }));
		await settle();
		act(() => send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(refreshes).toHaveLength(0);
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Settings" }));
		await settle();
		const loaded = Promise.withResolvers<void>();
		refresh = () => loaded.promise;
		act(() => send({ type: "event", cursor: "DYTEST-2", kind: "message.changed", ids: [id(1)] }));
		await settle();
		expect(refreshes).toHaveLength(1);
		act(() => {
			void application.close();
		});
		expect(refreshes[0]?.aborted).toBe(true);
		loaded.resolve();
		await expect(seen.at(-1)?.client.getOwnerSettings()).rejects.toThrow("API request failed");
	});
});

import { createApiClient } from "@draftyak/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ApplicationController,
	createApplicationController,
} from "../../src/app/application-controller.ts";
import { SettingsView } from "../../src/settings/SettingsView.tsx";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
});

const SETTINGS = "/api/v1/settings";
const defaults = {
	zone: "UTC",
	workingHours: { days: ["mon", "tue"], start: "09:00", end: "17:00" },
};

interface Exchange {
	readonly method: string;
	readonly answer: (value: unknown, status?: number) => Promise<void>;
}
let exchanges: Exchange[];
let controller: ApplicationController;

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
function last(method: string): Exchange {
	const found = exchanges.at(-1);
	if (found?.method !== method) throw new Error(`DYTEST expected an open ${method}`);
	return found;
}

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	exchanges = [];
	const client = createApiClient({
		baseUrl: new URL("https://dytest-hub.example.invalid/"),
		transport: {
			fetch(request) {
				const headers = { "content-type": "application/json" };
				if (new URL(request.url).pathname !== SETTINGS)
					return Promise.resolve(Response.json({ accounts: [], nextId: null }, { headers }));
				const response = Promise.withResolvers<Response>();
				exchanges.push({
					method: request.method,
					async answer(value, status = 200) {
						response.resolve(Response.json(value, { status, headers }));
						await settle();
					},
				});
				return response.promise;
			},
		},
	});
	controller = createApplicationController(client);
	render(createElement(SettingsView, { controller }));
	act(() => void controller.start());
	await settle();
});
afterEach(async () => {
	cleanup();
	const closing = controller.close();
	for (const { answer } of exchanges) await answer(defaults);
	await closing;
	vi.unstubAllGlobals();
});

const start = () => screen.getByLabelText<HTMLInputElement>("Working hours start");
const save = () => screen.getByRole("button", { name: "Use these settings" });
const status = (text: string) => screen.getByText(text);
function refetch(): void {
	act(() => void controller.refetch(new AbortController().signal).catch(() => {}));
}

describe("settings view", () => {
	it("says that it loads before it shows what the hub has", async () => {
		expect(status("Loading settings").getAttribute("role")).toBe("status");
		expect(screen.queryByLabelText("Working hours start")).toBeNull();
		await last("GET").answer({
			...defaults,
			workingHours: { ...defaults.workingHours, start: "10:15" },
		});
		expect(start().value).toBe("10:15");
		expect(screen.queryByText("Loading settings")).toBeNull();
		expect(screen.queryByText("Settings saved.")).toBeNull();
	});

	it("asks for the first settings and shows what the hub saved", async () => {
		await last("GET").answer({ code: "NOT_FOUND" }, 404);
		status("No settings are saved yet. Check these and use them.");
		save().focus();
		fireEvent.click(save());
		await settle();
		expect(document.activeElement).toBe(status("Saving settings."));
		expect(start().disabled).toBe(true);
		await last("PUT").answer({
			...defaults,
			workingHours: { ...defaults.workingHours, start: "07:45" },
		});
		expect(document.activeElement).toBe(status("Settings saved."));
		expect(start().value).toBe("07:45");
		expect(start().disabled).toBe(false);
		expect(exchanges.map(({ method }) => method)).toEqual(["GET", "PUT"]);
	});

	it("leaves the focus alone when it isn't in the fields", async () => {
		await last("GET").answer(defaults);
		const elsewhere = document.createElement("button");
		document.body.append(elsewhere);
		elsewhere.focus();
		fireEvent.change(start(), { target: { value: "08:30" } });
		fireEvent.click(save());
		await settle();
		expect(document.activeElement).toBe(elsewhere);
		await last("PUT").answer(defaults);
		expect(document.activeElement).toBe(elsewhere);
		elsewhere.remove();
	});

	it("goes on with typing after a check that found nothing new", async () => {
		await last("GET").answer(defaults);
		start().focus();
		fireEvent.change(start(), { target: { value: "08:30" } });
		refetch();
		await settle();
		expect(start().disabled).toBe(true);
		expect(document.activeElement).toBe(status("Checking the saved settings."));
		await last("GET").answer(defaults);
		expect(document.activeElement).toBe(start());
		expect(start().value).toBe("08:30");
	});

	it("shows what another window saved and keeps the focus in the settings", async () => {
		await last("GET").answer(defaults);
		start().focus();
		refetch();
		await settle();
		await last("GET").answer({ ...defaults, zone: "Asia/Tokyo" });
		expect(screen.getByLabelText<HTMLInputElement>("Owner time zone").value).toBe("Asia/Tokyo");
		expect(screen.getByRole("region").contains(document.activeElement)).toBe(true);
	});

	it("offers another check until one succeeds", async () => {
		await last("GET").answer(defaults);
		refetch();
		await settle();
		await last("GET").answer({ code: "UNAVAILABLE" }, 503);
		for (const [answer, code] of [
			[{ code: "UNAVAILABLE" }, 503],
			[defaults, 200],
		] as const) {
			expect(screen.getByRole("alert").textContent).toBe("The saved settings couldn't be checked.");
			expect(start().disabled).toBe(true);
			const again = screen.getByRole("button", { name: "Check again" });
			again.focus();
			fireEvent.click(again);
			await settle();
			expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
			await last("GET").answer(answer, code);
		}
		expect(screen.queryByRole("alert")).toBeNull();
		expect(start().disabled).toBe(false);
	});

	it("offers a new load when the settings can't be loaded or saved", async () => {
		await last("GET").answer({ code: "UNAVAILABLE", detail: "DYTEST private" }, 503);
		const reload = async () => {
			expect(screen.getByRole("alert").textContent).toBe("Settings unavailable");
			expect(document.body.textContent).not.toContain("DYTEST");
			const retry = screen.getByRole("button", { name: "Retry settings" });
			retry.focus();
			fireEvent.click(retry);
			await settle();
			expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
			await last("GET").answer(defaults);
		};
		await reload();
		fireEvent.change(start(), { target: { value: "08:30" } });
		start().focus();
		fireEvent.keyDown(start(), { key: "Enter" });
		await settle();
		await last("PUT").answer({ code: "UNAVAILABLE", detail: "DYTEST private" }, 503);
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
		await reload();
		expect(start().value).toBe("09:00");
	});

	it("shows nothing once the controller has left the settings or closed", async () => {
		await last("GET").answer(defaults);
		act(() => controller.navigate("inbox"));
		expect(document.body.textContent).toBe("");
		act(() => controller.navigate("settings"));
		await settle();
		expect(screen.getByRole("region")).toBeTruthy();
		act(() => void controller.close());
		expect(document.body.textContent).toBe("");
	});
});

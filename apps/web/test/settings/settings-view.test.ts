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
const zone = () => screen.getByLabelText<HTMLInputElement>("Owner time zone");
const save = () => screen.getByRole("button", { name: "Use these settings" });
const status = (text: string) => screen.getByText(text);
const from = (time: string) => ({
	...defaults,
	workingHours: { ...defaults.workingHours, start: time },
});
const NOT_SAVED = "Your last settings weren't saved. Check them and use them again.";
const UNCONFIRMED = "Your settings may not have been saved. What you typed is kept.";
const OVERTAKEN = "Other settings were saved in the meantime. Using these replaces them.";
const UNCHECKED = "The saved settings couldn't be checked.";
const type = (value: string) => fireEvent.change(start(), { target: { value } });
async function press(button: HTMLElement): Promise<void> {
	button.focus();
	fireEvent.click(button);
	await settle();
}
async function trySaving(value: string): Promise<void> {
	type(value);
	await press(save());
}
function refetch(): void {
	act(() => void controller.refetch(new AbortController().signal).catch(() => {}));
}
const methods = () => exchanges.map(({ method }) => method);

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

	it("changes nothing on the page while it checks the settings by itself", async () => {
		await last("GET").answer(defaults);
		start().focus();
		type("08:3");
		const page = document.body.innerHTML;
		refetch();
		await settle();
		expect(methods()).toEqual(["GET", "GET"]);
		// Not even the button may move away from under the mouse.
		expect(document.body.innerHTML).toBe(page);
		expect(document.activeElement).toBe(start());
		type("08:30");
		await last("GET").answer(defaults);
		expect(document.activeElement).toBe(start());
		expect(start().value).toBe("08:30");
	});

	it("saves once a running check has found nothing else", async () => {
		await last("GET").answer(defaults);
		type("08:30");
		refetch();
		await settle();
		await press(save());
		expect(document.activeElement).toBe(status("Saving settings."));
		expect(start().disabled).toBe(true);
		expect(methods()).toEqual(["GET", "GET"]);
		await last("GET").answer(defaults);
		status("Saving settings.");
		await last("PUT").answer(from("08:30"));
		expect(document.activeElement).toBe(status("Settings saved."));
		expect(start().value).toBe("08:30");
		expect(methods()).toEqual(["GET", "GET", "PUT"]);
	});

	it("asks again before a save replaces what a running check has found", async () => {
		await last("GET").answer(defaults);
		type("08:30");
		refetch();
		await settle();
		await press(save());
		await last("GET").answer(from("10:00"));
		status(`${NOT_SAVED} ${OVERTAKEN}`);
		expect(start().value).toBe("08:30");
		expect(document.activeElement).toBe(save());
		await press(save());
		await last("PUT").answer(from("08:30"));
		status("Settings saved.");
		expect(methods()).toEqual(["GET", "GET", "PUT"]);
	});

	it("checks again before it saves when the last check failed", async () => {
		await last("GET").answer(defaults);
		refetch();
		await settle();
		await last("GET").answer({ code: "UNAVAILABLE" }, 503);
		await trySaving("08:30");
		await last("GET").answer({ code: "UNAVAILABLE" }, 503);
		expect(screen.getByRole("alert").textContent).toBe(UNCHECKED);
		status(NOT_SAVED);
		expect(start().value).toBe("08:30");
		await press(save());
		expect(screen.queryByRole("alert")).toBeNull();
		await last("GET").answer(defaults);
		await last("PUT").answer(from("08:30"));
		status("Settings saved.");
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
			expect(screen.getByRole("alert").textContent).toBe(UNCHECKED);
			expect(start().disabled).toBe(false);
			type("08:30");
			await press(screen.getByRole("button", { name: "Check again" }));
			expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
			status("Checking the saved settings.");
			await last("GET").answer(answer, code);
		}
		expect(screen.queryByRole("alert")).toBeNull();
		expect(start().value).toBe("08:30");
	});

	it("offers a new load when the settings can't be loaded", async () => {
		await last("GET").answer({ code: "UNAVAILABLE", detail: "DYTEST private" }, 503);
		expect(screen.getByRole("alert").textContent).toBe("Settings unavailable");
		expect(document.body.textContent).not.toContain("DYTEST");
		await press(screen.getByRole("button", { name: "Retry settings" }));
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
		await last("GET").answer(defaults);
		expect(start().value).toBe("09:00");
	});

	it("says that settings are saved until the owner types again", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		await last("PUT").answer(from("08:30"));
		status("Settings saved.");
		refetch();
		await settle();
		await last("GET").answer(from("08:30"));
		status("Settings saved.");
		type("07:00");
		expect(screen.queryByText("Settings saved.")).toBeNull();
	});

	it.each([
		["the settings that were loaded", defaults, 200],
		["the first proposal", { code: "NOT_FOUND" }, 404],
	] as const)(
		"keeps what is typed over %s when another window saves",
		async (_name, loaded, code) => {
			await last("GET").answer(loaded, code);
			type("08:30");
			refetch();
			await settle();
			await last("GET").answer({ ...from("10:00"), zone: "Asia/Tokyo" });
			expect(start().value).toBe("08:30");
			expect(zone().value).toBe("UTC");
			expect(status(OVERTAKEN).getAttribute("role")).toBe("status");
			refetch();
			await settle();
			await last("GET").answer({ ...from("10:00"), zone: "Asia/Tokyo" });
			expect(start().value).toBe("08:30");
			await press(save());
			expect(start().value).toBe("08:30");
			await last("PUT").answer(from("08:30"));
			status("Settings saved.");
			expect(screen.queryByText(OVERTAKEN)).toBeNull();
			expect(start().value).toBe("08:30");
		},
	);

	it("follows other windows again once nothing typed is left to save", async () => {
		await last("GET").answer(defaults);
		type("10:00");
		refetch();
		await settle();
		await last("GET").answer(from("10:00"));
		status(OVERTAKEN);
		await press(save());
		await last("GET").answer(from("10:00"));
		expect(screen.queryByText(OVERTAKEN)).toBeNull();
		refetch();
		await settle();
		await last("GET").answer(from("11:00"));
		expect(start().value).toBe("11:00");
		expect(exchanges.map(({ method }) => method)).not.toContain("PUT");
	});

	it.each([
		["by the check itself", true, "08:00"],
		["later", false, "08:00"],
		["while the owner typed on", false, "08:05"],
	])("says what else was saved after a refused save, found %s", async (_when, early, shown) => {
		const elsewhere = { ...defaults, zone: "Europe/Paris" };
		await last("GET").answer(defaults);
		await trySaving("08:00");
		await last("PUT").answer({ code: "UNAVAILABLE" }, 503);
		await press(screen.getByRole("button", { name: "Check the saved settings" }));
		if (!early) {
			await last("GET").answer(defaults);
			status(NOT_SAVED);
			type(shown);
			refetch();
			await settle();
		}
		await last("GET").answer(elsewhere);
		status(`${NOT_SAVED} ${OVERTAKEN}`);
		expect(start().value).toBe(shown);
		expect(zone().value).toBe("UTC");
		await press(save());
		await last("PUT").answer({ code: "UNAVAILABLE" }, 503);
		await press(screen.getByRole("button", { name: "Check the saved settings" }));
		await last("GET").answer(elsewhere);
		// The owner knew of those settings when this save was tried.
		status(NOT_SAVED);
	});

	it("says nothing about a save with the same settings", async () => {
		await last("GET").answer(defaults);
		type("08:30");
		refetch();
		await settle();
		const days = defaults.workingHours.days.toReversed();
		await last("GET").answer({ ...defaults, workingHours: { ...defaults.workingHours, days } });
		expect(start().value).toBe("08:30");
		expect(screen.queryByText(OVERTAKEN)).toBeNull();
	});

	it("doesn't call what another window saved its own save", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		await last("PUT").answer(from("08:30"));
		refetch();
		await settle();
		await last("GET").answer(from("10:00"));
		expect(start().value).toBe("10:00");
		expect(screen.queryByText("Settings saved.")).toBeNull();
	});

	it("keeps what was typed when the hub refuses a later save", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		await last("PUT").answer(from("08:30"));
		await trySaving("07:00");
		await last("PUT").answer({ code: "UNAVAILABLE", detail: "DYTEST private" }, 503);
		expect(screen.getByRole("alert").textContent).toBe(UNCONFIRMED);
		expect(document.body.textContent).not.toContain("DYTEST");
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Settings" }));
		await press(screen.getByRole("button", { name: "Check the saved settings" }));
		await last("GET").answer(from("08:30"));
		expect(status(NOT_SAVED).getAttribute("role")).toBe("status");
		expect(screen.queryByText("Settings saved.")).toBeNull();
		expect(start().value).toBe("07:00");
		await press(save());
		await last("PUT").answer(from("07:00"));
		status("Settings saved.");
		expect(start().value).toBe("07:00");
		expect(exchanges.map(({ method }) => method)).toEqual(["GET", "PUT", "PUT", "GET", "PUT"]);
	});

	it("keeps what was typed when a refresh waits for the refused save", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		await last("PUT").answer(from("08:30"));
		await trySaving("07:00");
		refetch();
		await last("PUT").answer({ code: "UNAVAILABLE" }, 503);
		await last("GET").answer({ code: "UNAVAILABLE" }, 503);
		expect(screen.getByRole("alert").textContent).toBe(UNCONFIRMED);
		refetch();
		await settle();
		await last("GET").answer(from("08:30"));
		status(NOT_SAVED);
		expect(screen.queryByText("Settings saved.")).toBeNull();
		expect(start().value).toBe("07:00");
	});

	it("finds a save whose answer was lost", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		await last("PUT").answer({ code: "UNAVAILABLE" }, 503);
		await press(screen.getByRole("button", { name: "Check the saved settings" }));
		await last("GET").answer(from("08:30"));
		status("Settings saved.");
		expect(start().value).toBe("08:30");
	});

	it("drops what wasn't saved when the owner goes back to the settings in force", async () => {
		await last("GET").answer(defaults);
		await trySaving("08:30");
		refetch();
		await last("PUT").answer({ code: "UNAVAILABLE" }, 503);
		await last("GET").answer(defaults);
		status(NOT_SAVED);
		await trySaving("09:00");
		await last("GET").answer(defaults);
		expect(screen.queryByText(NOT_SAVED)).toBeNull();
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

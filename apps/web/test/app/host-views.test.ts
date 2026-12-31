import { EventFrame } from "@draftyak/protocol/device-api";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, fireEvent, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type ApplicationExtension,
	type ExtendedApplication,
	type MountApplicationOptions,
	type MountedApplication,
	mountApplication,
} from "../../src/app/mount-application.tsx";
import type { OpenReview } from "../../src/approvals/send-approvals.ts";
import { mailbox } from "../desktop/desktop-fixtures.ts";
import { id, scriptedMail } from "./scripted-mail.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

const SETTINGS = { zone: "UTC", workingHours: { days: ["mon"], start: "09:00", end: "17:00" } };
const element = document.createElement("div");
let application: MountedApplication | undefined;
let reachable: boolean;
let send: (frame: unknown) => void;
let extension: ApplicationExtension & {
	readonly refetch: ReturnType<typeof vi.fn<ApplicationExtension["refetch"]>>;
	readonly close: ReturnType<typeof vi.fn<ApplicationExtension["close"]>>;
};
let zone: () => unknown;

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 8; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
async function mount(options: Partial<MountApplicationOptions> = {}): Promise<void> {
	act(() => {
		application = mountApplication(element, {
			platform: {
				async fetch(request) {
					if (!reachable) throw new Error("DYTEST private");
					const accounts = new URL(request.url).pathname === "/api/v1/accounts";
					return Response.json(accounts ? { accounts: [], nextId: null } : SETTINGS);
				},
				events(_request, signal, receive) {
					send = (frame) => receive(EventFrame.parse(frame));
					return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
				},
				async close() {},
			},
			baseUrl: new URL("https://dytest-hub.example.invalid/"),
			...options,
		});
	});
	await settle();
}
const extend: MountApplicationOptions["extend"] = ({ ownerSettings }) => {
	zone = () => ownerSettings.getSnapshot();
	return extension;
};
/** The application with the mail of two accounts, as a host's own view gets it. */
async function mountWithMail(): Promise<ExtendedApplication> {
	const mail = scriptedMail();
	const accounts = [1, 2].map((value) => ({
		account: { ...mailbox, id: id(value), alias: `dytest-${value}` },
		generation: 1,
		signInNeeded: null,
	}));
	let host: ExtendedApplication | undefined;
	await mount({
		history: createMemoryHistory(),
		platform: {
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/api/v1/accounts") return Response.json({ accounts, nextId: null });
				if (pathname === "/api/v1/settings") return Response.json(SETTINGS);
				const answer = await mail.answer(request);
				return Response.json(answer ?? { code: "NOT_FOUND" }, { status: answer ? 200 : 404 });
			},
			events: (_request, signal) =>
				new Promise((resolve) => signal.addEventListener("abort", () => resolve())),
			async close() {},
		},
		extend(application) {
			host = application;
			return extension;
		},
	});
	if (host === undefined) throw new Error("DYTEST the host got no application");
	return host;
}
const labels = () =>
	screen
		.getAllByRole("button")
		.map((each) => each.textContent)
		.filter((label) => ["Inbox", "Review", "Settings", "DYTEST hub"].includes(label ?? ""));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	reachable = true;
	extension = {
		views: [
			{
				view: "hub",
				label: "DYTEST hub",
				component: () => createElement("p", null, "DYTEST hub view"),
			},
		],
		refetch: vi.fn(async () => {}),
		close: vi.fn(async () => {}),
	};
	window.location.hash = "";
	document.body.append(element);
});
afterEach(async () => {
	await act(async () => application?.close().catch(() => {}));
	application = undefined;
	element.remove();
	vi.unstubAllGlobals();
});

it("neither offers nor opens another host's view by itself", async () => {
	window.location.hash = "#/hub";
	await mount();
	expect(labels()).toEqual(["Inbox", "Review", "Settings"]);
	expect(screen.getByText("No accounts")).toBeTruthy();
	expect(window.location.hash).toBe("#/inbox");
});

it("opens the host's view from the navigation and keeps it out of the address", async () => {
	await mount({ history: createMemoryHistory(), extend });
	const address = window.location.href;
	expect(labels()).toEqual(["Inbox", "Review", "Settings", "DYTEST hub"]);
	fireEvent.click(screen.getByRole("button", { name: "DYTEST hub" }));
	await settle();
	expect(screen.getByText("DYTEST hub view")).toBeTruthy();
	expect(window.location.href).toBe(address);
	expect(zone()).toMatchObject({ status: "ready", editor: { value: SETTINGS } });
});

it("refreshes the host's views with the others and reports their failure like any other", async () => {
	await mount({ extend });
	act(() => send({ type: "ready", cursor: "DYTEST-1" }));
	await settle();
	expect(extension.refetch).toHaveBeenCalledOnce();
	expect(screen.getByText("Live updates current.")).toBeTruthy();
	extension.refetch.mockRejectedValueOnce(new Error("DYTEST private"));
	act(() =>
		send({
			type: "event",
			cursor: "DYTEST-2",
			kind: "account.changed",
			ids: [String(1).padStart(26, "0")],
		}),
	);
	await settle();
	expect(screen.getByText("Live update refresh unavailable.")).toBeTruthy();
	expect(document.body.textContent).not.toContain("DYTEST private");
});

it("takes the host's view away while the hub can't be reached", async () => {
	reachable = false;
	await mount({ history: createMemoryHistory(), extend });
	expect(screen.getByRole("heading", { name: "No connection to your hub" })).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "DYTEST hub" }));
	await settle();
	expect(document.body.textContent).not.toContain("DYTEST hub view");
	reachable = true;
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	await settle();
	expect(screen.getByText("DYTEST hub view")).toBeTruthy();
});

it("opens the reply that a host's view asks for, also of another account", async () => {
	const host = await mountWithMail();
	for (const conversation of [21, 11]) {
		fireEvent.click(screen.getByRole("button", { name: "DYTEST hub" }));
		await settle();
		expect(screen.queryByLabelText("Draft body")).toBeNull();
		expect(await act(() => host.showDraft(id(400 + conversation)))).toBe(true);
		// The conversation, its reply and the sends of that come after each other.
		for (let answer = 0; answer < 3; answer++) await settle();
		expect(screen.getByLabelText<HTMLTextAreaElement>("Draft body").value).toBe(
			`Reply ${conversation}`,
		);
		expect(document.activeElement).toBe(element.querySelector("main"));
	}
});

it("stays with the host's view when its draft can't be shown", async () => {
	const host = await mountWithMail();
	fireEvent.click(screen.getByRole("button", { name: "DYTEST hub" }));
	await settle();
	expect(await act(() => host.showDraft(id(499)))).toBe(false);
	expect(screen.getByText("DYTEST hub view")).toBeTruthy();
});

it("opens the host's window for an approval, and has none without it", async () => {
	expect((await mountWithMail()).approvals.canOpen()).toBe(false);
	await act(async () => application?.close());
	const openReview = vi.fn<OpenReview>(async () => ({ status: "opened", code: null }));
	extension = { ...extension, openReview };
	const { approvals } = await mountWithMail();
	expect(approvals.canOpen()).toBe(true);
	await act(() => approvals.open(id(700)));
	expect(openReview).toHaveBeenCalledExactlyOnceWith(
		{ kind: "send", ids: [id(700)] },
		expect.any(AbortSignal),
	);
});

it("ends the host's views with the application and waits for them", async () => {
	const ended = Promise.withResolvers<void>();
	extension.close.mockReturnValueOnce(ended.promise);
	await mount({ extend });
	const closed = vi.fn();
	const closing = application?.close().then(closed);
	await settle();
	expect(extension.close).toHaveBeenCalledOnce();
	expect(closed).not.toHaveBeenCalled();
	ended.resolve();
	await act(async () => closing);
	expect(closed).toHaveBeenCalledOnce();
});

it("fails the close when the host's views couldn't end", async () => {
	extension.close.mockRejectedValueOnce(new Error("DYTEST private"));
	await mount({ extend });
	const closing = application?.close();
	application = undefined;
	await expect(closing).rejects.toThrow("Application cleanup failed");
});

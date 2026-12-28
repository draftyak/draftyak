import { EventFrame, type EventsRequest } from "@draftyak/protocol/device-api";
import { Account } from "@draftyak/protocol/entities/account";
import { OwnerSettings } from "@draftyak/protocol/entities/settings";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MountedApplication, mountApplication } from "../../src/app/mount-application.tsx";
import { createUnavailableSpaPlatform, type SpaPlatform } from "../../src/platform/spa-platform.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	// The router resets the scroll position after a change of view, which jsdom only reports.
	window.scrollTo = () => {};
});

const origin = "https://dytest-hub.example.invalid";
const SETTINGS = "/api/v1/settings";
const ACCOUNTS = "/api/v1/accounts";
const UNREACHABLE = "The hub can't be reached. Check that it is running, then try again.";
const id = (value: number): string => String(value).padStart(26, "0");

interface Stream {
	readonly request: EventsRequest;
	readonly signal: AbortSignal;
	send(frame: unknown): void;
	end(): void;
}

interface Hub {
	readonly platform: SpaPlatform;
	readonly requests: string[];
	readonly bodies: unknown[];
	readonly streams: Stream[];
	readonly closed: () => number;
	alias: string;
	settings: OwnerSettings;
	/** What a request meets: an answer, no hub, an error answer, or a hub that doesn't answer yet. */
	mode: "answer" | "unreachable" | "failing" | "silent";
	release(): void;
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function account(value: number, alias: string) {
	return Account.parse({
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
	});
}

function recordingHub(): Hub {
	const waiting: (() => void)[] = [];
	let closes = 0;
	async function answer(request: Request): Promise<Response> {
		const url = new URL(request.url);
		expect(url.origin).toBe(origin);
		const target = url.pathname + url.search;
		hub.requests.push(`${request.method} ${target}`);
		if (hub.mode === "silent") await new Promise<void>((resolve) => waiting.push(resolve));
		if (hub.mode === "unreachable") throw new Error("DYTEST private transport detail");
		if (hub.mode === "failing") return json({ code: "UNAVAILABLE" }, 503);
		if (request.method === "PUT") {
			hub.settings = OwnerSettings.parse(await request.json());
			hub.bodies.push(hub.settings);
		}
		if (target === SETTINGS) return json(hub.settings);
		if (target !== ACCOUNTS) return json({ code: "NOT_FOUND" }, 404);
		return json({
			accounts: [
				{ account: account(1, hub.alias), generation: 1 },
				{ account: account(2, "second"), generation: 1 },
			],
			nextId: null,
		});
	}
	const hub: Hub = {
		requests: [],
		bodies: [],
		streams: [],
		closed: () => closes,
		alias: "first",
		mode: "answer",
		settings: OwnerSettings.parse({
			zone: "UTC",
			workingHours: { days: ["mon", "tue"], start: "09:00", end: "17:00" },
		}),
		release() {
			for (const resume of waiting.splice(0)) resume();
		},
		platform: {
			fetch: answer,
			events(request, signal, receive) {
				if (hub.mode === "unreachable") return Promise.reject(new Error("DYTEST no stream"));
				const ended = Promise.withResolvers<void>();
				hub.streams.push({
					request,
					signal,
					send: (frame) => receive(EventFrame.parse(frame)),
					end: ended.resolve,
				});
				return ended.promise;
			},
			async close() {
				closes += 1;
				// The platform still sees every abort.
				expect(hub.streams.every(({ signal }) => signal.aborted)).toBe(true);
			},
		},
	};
	return hub;
}

const mounted: { readonly application: MountedApplication; readonly end: () => void }[] = [];

function mount(platform: SpaPlatform, release: () => void = () => {}): MountedApplication {
	const element = document.createElement("div");
	document.body.append(element);
	let application!: MountedApplication;
	act(() => {
		application = mountApplication(element, {
			platform,
			baseUrl: new URL(`${origin}/`),
			// This hub has no list of providers, whatever the client can ask for.
			providerCalls: { listAiInstances: undefined },
		});
	});
	mounted.push({
		application,
		end() {
			release();
			element.remove();
		},
	});
	return application;
}

function endStreams(hub: Hub): () => void {
	return () => {
		hub.release();
		for (const stream of hub.streams) stream.end();
	};
}

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}

async function open(hub: Hub, hash = ""): Promise<MountedApplication> {
	window.location.hash = hash;
	const application = mount(hub.platform, endStreams(hub));
	await settle();
	return application;
}

function stream(hub: Hub, index = 0): Stream {
	const found = hub.streams[index];
	if (found === undefined) throw new Error("DYTEST expected an open event stream");
	return found;
}

const view = (name: string) =>
	within(screen.getByRole("navigation", { name: "Primary views" })).getByRole("button", { name });
const marked = () =>
	screen.getAllByRole("button").find((button) => button.getAttribute("aria-current") === "page")
		?.textContent;

async function visit(name: string): Promise<void> {
	fireEvent.click(view(name));
	await settle();
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
	await act(async () => {
		for (const { application, end } of mounted.splice(0)) {
			const closing = application.close();
			end();
			await closing;
		}
	});
	window.history.replaceState(null, "", window.location.pathname);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("mounted application", () => {
	it("loads the settings and the accounts once and opens one event stream in strict mode", async () => {
		const hub = recordingHub();
		await open(hub);
		expect(hub.requests.toSorted()).toEqual([`GET ${ACCOUNTS}`, `GET ${SETTINGS}`]);
		expect(hub.streams).toHaveLength(1);
		expect(stream(hub).request).toEqual({ after: null });
		expect(screen.getByRole("list", { name: "Accounts" }).children).toHaveLength(2);
		expect(screen.getByText("Connecting live updates.")).toBeTruthy();
	});

	it.each(["at once", "while the first load runs"])(
		"refreshes after the first load when the stream is ready %s",
		async (moment) => {
			const hub = recordingHub();
			hub.mode = "silent";
			const ready = { type: "ready", cursor: "DYTEST-1" };
			const { events } = hub.platform;
			mount(
				{
					...hub.platform,
					events(request, signal, receive) {
						const ended = events(request, signal, receive);
						if (moment === "at once") stream(hub).send(ready);
						return ended;
					},
				},
				endStreams(hub),
			);
			await settle();
			if (moment !== "at once") act(() => stream(hub).send(ready));
			await settle();
			expect(hub.requests).toHaveLength(2);
			hub.mode = "answer";
			hub.release();
			await settle();
			expect(hub.requests.slice(2).sort()).toEqual([`GET ${ACCOUNTS}`, `GET ${SETTINGS}`]);
			expect(screen.getByText("Live updates current.")).toBeTruthy();
			expect(screen.queryByRole("alert")).toBeNull();
		},
	);

	it("sends one PUT for one save and shows what the hub answered", async () => {
		const hub = recordingHub();
		await open(hub, "#/settings");
		fireEvent.change(screen.getByLabelText("Working hours start"), { target: { value: "08:30" } });
		fireEvent.click(screen.getByRole("button", { name: "Use these settings" }));
		await settle();
		expect(hub.requests.filter((line) => line.startsWith("PUT"))).toEqual([`PUT ${SETTINGS}`]);
		expect(hub.requests).toHaveLength(3);
		expect(hub.bodies).toEqual([
			{ zone: "UTC", workingHours: { days: ["mon", "tue"], start: "08:30", end: "17:00" } },
		]);
		expect(screen.getByText("Settings saved.")).toBeTruthy();
		expect(screen.getByLabelText<HTMLInputElement>("Working hours start").value).toBe("08:30");
	});

	it("says once that settings were saved and keeps the ones that weren't over a visit elsewhere", async () => {
		const hub = recordingHub();
		await open(hub, "#/settings");
		const start = () => screen.getByLabelText<HTMLInputElement>("Working hours start");
		const save = async (time: string) => {
			fireEvent.change(start(), { target: { value: time } });
			fireEvent.click(screen.getByRole("button", { name: "Use these settings" }));
			await settle();
		};
		await save("08:30");
		expect(screen.getByText("Settings saved.")).toBeTruthy();
		await visit("Inbox");
		await visit("Settings");
		expect(screen.queryByText("Settings saved.")).toBeNull();
		hub.mode = "failing";
		await save("07:00");
		hub.mode = "answer";
		await visit("Inbox");
		await visit("Settings");
		fireEvent.click(screen.getByRole("button", { name: "Check the saved settings" }));
		await settle();
		expect(screen.queryByText("Settings saved.")).toBeNull();
		expect(screen.getByText(/^Your last settings weren't saved\./)).toBeTruthy();
		expect(start().value).toBe("07:00");
		expect(hub.settings.workingHours.start).toBe("08:30");
	});

	it("reloads the shown data once for one event", async () => {
		const hub = recordingHub();
		await open(hub);
		act(() => stream(hub).send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		hub.requests.length = 0;
		hub.alias = "renamed";
		act(() =>
			stream(hub).send({
				type: "event",
				cursor: "DYTEST-2",
				kind: "account.changed",
				ids: [id(1)],
			}),
		);
		await settle();
		expect(hub.requests.toSorted()).toEqual([`GET ${ACCOUNTS}`, `GET ${SETTINGS}`]);
		expect(screen.getByRole("button", { name: /^renamed/ })).toBeTruthy();
		expect(hub.streams).toHaveLength(1);
	});

	it.each([
		["Inbox", "#/inbox", "Choose an account"],
		["Review", "#/review", "Choose an account to review proposals and scheduled sends."],
		["Settings", "#/settings", "Working days"],
		["AI providers", "#/providers", "AI providers aren't available in this version of DraftYak."],
	])("opens %s from its button and from the page address", async (name, hash, text) => {
		const hub = recordingHub();
		await open(hub, name === "Inbox" ? "#/settings" : "#/inbox");
		expect(screen.queryByText(text)).toBeNull();
		fireEvent.click(view(name));
		await settle();
		expect(screen.getByText(text)).toBeTruthy();
		expect(view(name).getAttribute("aria-current")).toBe("page");
		expect(window.location.hash).toBe(hash);

		act(() => window.history.back());
		await waitFor(() => expect(screen.queryByText(text)).toBeNull());
		act(() => {
			window.location.hash = hash;
		});
		await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
		expect(view(name).getAttribute("aria-current")).toBe("page");
		expect(hub.requests).toHaveLength(2);
	});

	it.each(["#/review", "#/settings"])("starts with the view in the address %s", async (hash) => {
		const hub = recordingHub();
		await open(hub, hash);
		expect(window.location.hash).toBe(hash);
		expect(view(hash === "#/review" ? "Review" : "Settings").getAttribute("aria-current")).toBe(
			"page",
		);
	});

	it.each(["", "#", "#/", "#/admin", "#/settings?platform=other", "#/settings#more"])(
		"starts with the inbox at the address %j",
		async (hash) => {
			const hub = recordingHub();
			await open(hub, hash);
			expect(screen.getByText("Choose an account")).toBeTruthy();
			expect(window.location.hash).toBe("#/inbox");
		},
	);

	it("keeps the chosen account and shows its newest name", async () => {
		const hub = recordingHub();
		await open(hub, "#/review");
		expect(screen.getByText("No account chosen.")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "first Email" }));
		await settle();
		expect(screen.getByText(/^Chosen account:/).textContent).toBe("Chosen account: first");
		fireEvent.click(view("Settings"));
		hub.alias = "renamed";
		act(() => stream(hub).send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText(/^Chosen account:/).textContent).toBe("Chosen account: renamed");
	});

	it("leaves each part its own error once the hub has answered", async () => {
		const hub = recordingHub();
		hub.mode = "failing";
		await open(hub, "#/settings");
		expect(screen.queryByText(UNREACHABLE)).toBeNull();
		expect(screen.getByText("Accounts unavailable")).toBeTruthy();
		expect(screen.getByText("Settings unavailable")).toBeTruthy();
		hub.mode = "unreachable";
		fireEvent.click(screen.getByRole("button", { name: "Retry settings" }));
		await settle();
		expect(screen.queryByText(UNREACHABLE)).toBeNull();
		hub.mode = "answer";
		fireEvent.click(screen.getByRole("button", { name: "Retry settings" }));
		await settle();
		expect(screen.getByLabelText("Owner time zone")).toBeTruthy();
	});
});

describe("closing the application", () => {
	it("aborts and waits for open requests, starts none and closes the platform once", async () => {
		const hub = recordingHub();
		hub.mode = "silent";
		const application = await open(hub);
		expect(hub.requests).toHaveLength(2);
		let settled = false;
		let closing!: Promise<void>;
		act(() => {
			closing = application.close();
		});
		void closing.then(() => {
			settled = true;
		});
		expect(application.close()).toBe(closing);
		expect(document.body.textContent).toBe("");
		expect(stream(hub).signal.aborted).toBe(true);
		expect(hub.closed()).toBe(1);
		window.location.hash = "#/settings";
		await settle();
		expect(settled).toBe(false);
		stream(hub).end();
		await settle();
		expect(settled).toBe(false);
		hub.mode = "answer";
		hub.release();
		await closing;
		await settle();
		expect(hub.requests).toHaveLength(2);
		expect(hub.streams).toHaveLength(1);
		expect(hub.closed()).toBe(1);
	});

	it("gives the browser its history back", async () => {
		const pushState = window.history.pushState;
		const hub = recordingHub();
		const application = await open(hub);
		expect(window.history.pushState).not.toBe(pushState);
		await act(async () => {
			const closing = application.close();
			stream(hub).end();
			await closing;
		});
		expect(window.history.pushState).toBe(pushState);
	});

	it("still writes a corrected address when it closes at once", async () => {
		window.location.hash = "#/admin";
		const hub = recordingHub();
		const application = mount(hub.platform, endStreams(hub));
		act(() => void application.close());
		expect(window.location.hash).toBe("#/inbox");
	});

	it("reports a platform that can't close without its reason", async () => {
		const hub = recordingHub();
		const application = await open(hub);
		hub.platform.close = async () => {
			throw new Error("DYTEST private close detail");
		};
		let closing!: Promise<void>;
		act(() => {
			closing = application.close();
		});
		stream(hub).end();
		await expect(closing).rejects.toThrow(/^Application cleanup failed$/);
		mounted.length = 0;
	});
});

describe("a hub that can't be reached", () => {
	it("shows one calm message with one button for the shipped platform", async () => {
		const platform = createUnavailableSpaPlatform();
		mount(platform);
		await settle();
		expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([UNREACHABLE]);
		expect(screen.queryAllByRole("status")).toEqual([]);
		const main = within(screen.getByRole("main"));
		expect(main.getAllByRole("button").map((button) => button.textContent)).toEqual(["Try again"]);
		expect(document.body.textContent).not.toMatch(/HUB_UNAVAILABLE|Loading|Connecting/);
		fireEvent.click(main.getByRole("button", { name: "Try again" }));
		expect(main.getByRole("status").textContent).toBe("Trying to reach the hub.");
		await settle();
		expect(main.getByRole("alert").textContent).toBe(UNREACHABLE);
		fireEvent.click(view("Settings"));
		await settle();
		expect(main.getByRole("alert").textContent).toBe(UNREACHABLE);
	});

	it("tries once per press and shows the application when the hub answers", async () => {
		const hub = recordingHub();
		hub.mode = "unreachable";
		await open(hub, "#/settings");
		expect(hub.requests).toHaveLength(2);
		expect(document.body.textContent).not.toContain("DYTEST");
		hub.mode = "silent";
		const button = screen.getByRole("button", { name: "Try again" });
		button.focus();
		fireEvent.click(button);
		fireEvent.click(button);
		await settle();
		expect(hub.requests).toHaveLength(4);
		expect(hub.streams).toHaveLength(1);
		expect(document.activeElement).toBe(button);
		hub.mode = "answer";
		hub.release();
		await settle();
		expect(hub.requests).toHaveLength(4);
		expect(screen.queryByText(UNREACHABLE)).toBeNull();
		expect(screen.getByLabelText("Owner time zone")).toBeTruthy();
		expect(screen.getByRole("list", { name: "Accounts on this page" })).toBeTruthy();
		// The focused button is gone, so the focus moves to what replaced it.
		expect(document.activeElement).toBe(document.querySelector(".application"));
	});

	it.each(["was never there", "is lost during the first load"])(
		"keeps the address and the marked view together when the hub %s",
		async (outage) => {
			const hub = recordingHub();
			hub.mode = "silent";
			window.location.hash = "";
			mount(
				outage === "was never there" ? createUnavailableSpaPlatform() : hub.platform,
				endStreams(hub),
			);
			await settle();
			// This navigation still waits for its view when the requests fail.
			fireEvent.click(view("Review"));
			hub.mode = "unreachable";
			hub.release();
			await settle();
			for (const name of ["Settings", "Review", "Inbox", "Settings"]) {
				await visit(name);
				expect([marked(), window.location.hash]).toEqual([name, `#/${name.toLowerCase()}`]);
			}
			act(() => window.history.back());
			await waitFor(() => expect(marked()).toBe("Inbox"));
			expect(window.location.hash).toBe("#/inbox");
			expect(screen.getAllByRole("alert").map(({ textContent }) => textContent)).toEqual([
				UNREACHABLE,
			]);
		},
	);

	it("lets a refresh wait for the reload that a press started", async () => {
		const hub = recordingHub();
		hub.mode = "silent";
		let refuse = true;
		mount(
			{
				...hub.platform,
				async fetch(request) {
					if (refuse && request.url.endsWith(SETTINGS)) throw new Error("DYTEST no hub");
					return hub.platform.fetch(request);
				},
			},
			endStreams(hub),
		);
		await settle();
		refuse = false;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		act(() => stream(hub).send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		hub.mode = "answer";
		hub.release();
		await waitFor(() => expect(screen.getByText("Live updates current.")).toBeTruthy());
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("button", { name: /^first/ })).toBeTruthy();
	});
});

import { EventFrame } from "@draftyak/protocol/device-api";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type MountedApplication, mountApplication } from "../../src/app/mount-application.tsx";
import { id, scriptedMail } from "./scripted-mail.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

const ORIGIN = "https://dytest-hub.example.invalid";
const SETTINGS = "/api/v1/settings";
const settingsFrom = (start: string) => ({
	zone: "UTC",
	workingHours: { days: ["mon"], start, end: "17:00" },
});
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

function changingHub() {
	const mail = scriptedMail();
	const requests: string[] = [];
	let settled = Promise.resolve();
	const hub = {
		requests,
		settings: settingsFrom("09:00"),
		/** The conversation whose only text isn't stored yet, so no list has it. */
		unparsed: id(12) as string | undefined,
		send(_frames: readonly object[]): void {},
		end(): void {},
		/** Keeps every answer back until the returned function is called. */
		hold(): () => void {
			const { promise, resolve } = Promise.withResolvers<void>();
			settled = promise;
			return resolve;
		},
		platform: {
			async fetch(request: Request): Promise<Response> {
				const { pathname, search } = new URL(request.url);
				requests.push(pathname + search);
				await settled;
				if (pathname === SETTINGS) return Response.json(hub.settings);
				if (pathname === "/api/v1/accounts")
					return Response.json({
						accounts: [{ account, generation: 1, signInNeeded: null }],
						nextId: null,
					});
				const value = await mail.answer(request);
				if (value === undefined) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
				if (pathname !== "/api/v1/conversations") return Response.json(value);
				const page = value as { readonly conversations: readonly { readonly id: string }[] };
				const conversations = page.conversations.filter((row) => row.id !== hub.unparsed);
				return Response.json({ ...page, conversations });
			},
			events(_request: unknown, _signal: AbortSignal, receive: (frame: EventFrame) => void) {
				hub.send = (frames) => {
					for (const frame of frames) receive(EventFrame.parse(frame));
				};
				return new Promise<void>((resolve) => {
					hub.end = resolve;
				});
			},
			async close(): Promise<void> {},
		},
	};
	return hub;
}

let hub: ReturnType<typeof changingHub>;
let application: MountedApplication;
let element: HTMLElement;
let cursor = 0;

const changed = (kind: string, ids: readonly string[]) => ({
	type: "event",
	cursor: `DYTEST-${++cursor}`,
	kind,
	ids,
});
/** What the hub writes for one mail: its parse job starts and ends, and its text is stored. */
const parsed = (message: number, conversation: number) => [
	changed("jobs.changed", [id(900_000 + message)]),
	changed("jobs.changed", [id(900_000 + message)]),
	changed("jobs.changed", [id(900_000 + message)]),
	changed("messages.changed", [id(message)]),
	changed("threads.changed", [id(conversation)]),
];
async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 12; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
async function send(frames: readonly object[]): Promise<void> {
	act(() => hub.send(frames));
	await settle();
}
async function open(hash: string): Promise<void> {
	window.location.hash = hash;
	act(() => {
		application = mountApplication(element, {
			platform: hub.platform,
			baseUrl: new URL(`${ORIGIN}/`),
		});
	});
	await settle();
	await send([{ type: "ready", cursor: "DYTEST-ready" }]);
}
async function press(name: RegExp, list: string): Promise<void> {
	fireEvent.click(within(screen.getByRole("list", { name: list })).getByRole("button", { name }));
	await settle();
}
const listed = () =>
	screen.getAllByText(/^Subject \d+$/).map(({ textContent }) => Number(textContent?.slice(8)));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	// jsdom has no layout, which the list of conversations needs.
	const isList = (item: Element) => item.classList.contains("inbox-panel__viewport");
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return DOMRect.fromRect(isList(this) ? { width: 800, height: 640 } : {});
	});
	vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
		return isList(this) ? 640 : 0;
	});
	hub = changingHub();
	element = document.createElement("div");
	document.body.append(element);
});
afterEach(async () => {
	await act(async () => {
		const closing = application.close();
		hub.end();
		await closing;
	});
	element.remove();
	window.history.replaceState(null, "", window.location.pathname);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("shows a mail as soon as the hub says that its text is stored", async () => {
	await open("#/inbox");
	await press(/first/, "Accounts");
	// Its metadata came first, and the list doesn't show a mail without its text.
	await send([changed("messages.changed", [id(121)]), changed("threads.changed", [id(12)])]);
	expect(listed()).toEqual([11]);
	hub.unparsed = undefined;
	await send([changed("messages.changed", [id(121)]), changed("threads.changed", [id(12)])]);
	expect(listed()).toEqual([12, 11]);
});

it("shows settings that were saved elsewhere, but not over what is being typed", async () => {
	await open("#/settings");
	const start = () => screen.getByLabelText<HTMLInputElement>("Working hours start");
	hub.settings = settingsFrom("10:00");
	await send([changed("settings.changed", [])]);
	expect(start().value).toBe("10:00");
	fireEvent.change(start(), { target: { value: "08:3" } });
	hub.settings = settingsFrom("11:00");
	const release = hub.hold();
	await send([changed("settings.changed", [])]);
	const { disabled } = start();
	fireEvent.change(start(), { target: { value: "08:30" } });
	release();
	await settle();
	expect(disabled).toBe(false);
	expect(start().value).toBe("08:30");
	expect(screen.getByText(/^Other settings were saved in the meantime\./)).toBeTruthy();
});

it("reads the page a bounded number of times while 500 mails are parsed", async () => {
	await open("#/inbox");
	await press(/first/, "Accounts");
	await press(/^Subject 11/, "Conversations");
	const rounds = () => hub.requests.filter((path) => path === SETTINGS).length;
	hub.requests.length = 0;
	const frames = Array.from({ length: 500 }, (_, mail) => parsed(1000 + mail, 100 + mail)).flat();
	// The hub sends one page of events per second.
	const pages = Array.from({ length: 25 }, (_, page) => frames.slice(page * 100, page * 100 + 100));
	for (const page of pages) await send(page);
	expect(rounds()).toBe(2 * pages.length);
	expect(hub.requests).toHaveLength(7 * rounds());

	// While the hub is slow, everything that arrives waits for one more round.
	hub.requests.length = 0;
	const release = hub.hold();
	for (const page of pages) await send(page);
	expect(rounds()).toBe(1);
	release();
	await settle();
	await settle();
	expect(rounds()).toBe(2);
	expect(hub.requests).toHaveLength(14);
	expect(screen.getByText("Live updates current.")).toBeTruthy();
});

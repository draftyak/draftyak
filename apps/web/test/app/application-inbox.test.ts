import { EventFrame } from "@draftyak/protocol/device-api";
import { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { Draft } from "@draftyak/protocol/entities/draft";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type MountedApplication, mountApplication } from "../../src/app/mount-application.tsx";
import { proposal, reviewOf } from "../approvals/proposal-fixture.ts";
import { id, scriptedMail } from "./scripted-mail.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

const CONVERSATIONS = "/api/v1/conversations";
const DRAFTS = "/api/v1/drafts";
const OUTBOX = "/api/v1/outbox";
const SCHEDULING = "/device/v1/scheduling";
const ORIGIN = "https://dytest-hub.example.invalid";
const ACCOUNTS_AND_SETTINGS = ["GET /api/v1/accounts", "GET /api/v1/settings"];
const INBOX_OF_11 = [
	`GET ${CONVERSATIONS}/${id(11)}/messages`,
	`GET ${CONVERSATIONS}?accountId=${id(1)}`,
	`GET ${DRAFTS}/${id(411)}`,
	`GET ${DRAFTS}?conversationId=${id(11)}`,
	`GET ${OUTBOX}?accountId=${id(1)}`,
];

interface Held {
	readonly line: string;
	readonly signal: AbortSignal;
	release(): void;
}

function scriptedHub() {
	const mail = scriptedMail();
	const requests: string[] = [];
	const saves: unknown[] = [];
	const held: Held[] = [];
	const hub = {
		mail,
		requests,
		saves,
		held,
		accounts: [1, 2],
		nextAccounts: null as string | null,
		proposals: [] as OutboxItem[],
		/** Paths that this hub doesn't know, that it can't serve, or whose answers wait for release. */
		unknown: undefined as RegExp | undefined,
		failing: undefined as RegExp | undefined,
		hold: undefined as RegExp | undefined,
		settings: true,
		closes: 0,
		send(_frame: unknown): void {},
		endStream(): void {},
		platform: {
			async fetch(request: Request): Promise<Response> {
				const { pathname, search } = new URL(request.url);
				const target = pathname + search;
				requests.push(`${request.method} ${target}`);
				if (request.method === "POST") saves.push(await request.clone().json());
				if (hub.hold?.test(target))
					await new Promise<void>((release) => {
						held.push({ line: `${request.method} ${target}`, signal: request.signal, release });
					});
				if (hub.unknown?.test(target)) return refusal(404, "NOT_FOUND");
				if (hub.failing?.test(target)) return refusal(503, "UNAVAILABLE");
				const value = await answer(request, pathname);
				return value === undefined ? refusal(404, "NOT_FOUND") : json(value);
			},
			events(_request: unknown, _signal: AbortSignal, receive: (frame: EventFrame) => void) {
				hub.send = (frame) => receive(EventFrame.parse(frame));
				return new Promise<void>((resolve) => {
					hub.endStream = resolve;
				});
			},
			async close(): Promise<void> {
				hub.closes += 1;
			},
		},
	};

	async function answer(request: Request, path: string): Promise<unknown> {
		if (path === "/api/v1/settings")
			return hub.settings
				? {
						zone: "America/Chicago",
						workingHours: { days: ["mon"], start: "09:00", end: "17:00" },
					}
				: undefined;
		if (path === "/api/v1/accounts")
			return {
				accounts: hub.accounts.map((value) => ({ account: account(value), generation: 1 })),
				nextId: hub.nextAccounts,
			};
		if (path === SCHEDULING) return { mode: "service", scheduler: "running", syncPaused: false };
		if (path === OUTBOX && hub.proposals.length > 0)
			return { accountId: id(1), items: hub.proposals, nextBefore: null };
		const waiting = hub.proposals.find((item) => path === `/device/v1/outbox/${item.id}/snapshot`);
		return waiting === undefined ? hub.mail.answer(request) : reviewOf(waiting);
	}
	return hub;
}
type Hub = ReturnType<typeof scriptedHub>;

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}
const refusal = (status: number, code: string): Response => json({ code }, status);

function account(value: number) {
	return {
		channel: "email",
		id: id(value),
		userId: id(800),
		alias: ["", "first", "second"][value],
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(801),
		address: `mailbox${value}@example.test`,
	};
}

let hub: Hub;
let application: MountedApplication;
let element: HTMLElement;

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 12; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
async function open(hash = "#/inbox"): Promise<void> {
	window.location.hash = hash;
	act(() => {
		application = mountApplication(element, {
			platform: hub.platform,
			baseUrl: new URL(`${ORIGIN}/`),
		});
	});
	await settle();
}
async function event(cursor: string): Promise<void> {
	const kind = "message.changed";
	act(() => hub.send({ type: "event", cursor, kind, ids: [id(111)] }));
	await settle();
}
async function press(name: string | RegExp, list?: string): Promise<void> {
	const place = list === undefined ? screen : within(screen.getByRole("list", { name: list }));
	fireEvent.click(place.getByRole("button", { name }));
	await settle();
}
const view = (name: string): Promise<void> => press(name);
const chooseAccount = (name: RegExp): Promise<void> => press(name, "Accounts");
async function openReply(): Promise<void> {
	await chooseAccount(/first/);
	await press(/^Subject 11Email/, "Conversations");
}
async function write(body: string): Promise<void> {
	fireEvent.change(field(), { target: { value: body } });
	await settle();
}
const field = () => screen.getByLabelText<HTMLTextAreaElement>("Draft body");
const question = () => document.querySelector("dialog[open]");
const alerts = () => screen.queryAllByRole("alert").map(({ textContent }) => textContent);
const leftText = (reply: number) =>
	screen.queryByLabelText<HTMLTextAreaElement>(
		new RegExp(`^Your unsaved text for Re: Subject ${reply}\\b`),
	);
/** True when the browser would ask before it closes the window. */
function holdsWindow(): boolean {
	const attempt = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(attempt);
	return attempt.defaultPrevented;
}
const shownView = () =>
	within(screen.getByRole("navigation", { name: "Primary views" })).getByRole("button", {
		current: "page",
	}).textContent;

const rectangle = HTMLElement.prototype.getBoundingClientRect;
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

// jsdom has neither a layout, which the list of conversations needs, nor modal dialogs or scrolling.
beforeAll(() => {
	const isList = (item: HTMLElement) => item.classList.contains("inbox-panel__viewport");
	Object.defineProperties(HTMLElement.prototype, {
		getBoundingClientRect: {
			configurable: true,
			writable: true,
			value(this: HTMLElement) {
				return isList(this) ? DOMRect.fromRect({ width: 800, height: 640 }) : rectangle.call(this);
			},
		},
		clientHeight: {
			configurable: true,
			get(this: HTMLElement) {
				return isList(this) ? 640 : 0;
			},
		},
		scrollTo: {
			configurable: true,
			value(this: HTMLElement, { top }: ScrollToOptions) {
				if (top !== undefined) this.scrollTop = top;
			},
		},
	});
	Object.defineProperties(HTMLDialogElement.prototype, {
		showModal: {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.open = true;
			},
		},
		close: {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.open = false;
				queueMicrotask(() => this.dispatchEvent(new Event("close")));
			},
		},
	});
});
afterAll(() => {
	for (const name of ["showModal", "close"])
		Reflect.deleteProperty(HTMLDialogElement.prototype, name);
	for (const name of ["getBoundingClientRect", "scrollTo"])
		Reflect.deleteProperty(HTMLElement.prototype, name);
	if (height === undefined) Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
	else Object.defineProperty(HTMLElement.prototype, "clientHeight", height);
});
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	hub = scriptedHub();
	element = document.createElement("div");
	document.body.append(element);
});
afterEach(async () => {
	hub.hold = undefined;
	await act(async () => {
		const closing = application.close();
		hub.endStream();
		for (const { release } of hub.held) release();
		await closing;
	});
	element.remove();
	window.history.replaceState(null, "", window.location.pathname);
	vi.unstubAllGlobals();
});

describe("the inbox of the application", () => {
	it("reads a message and saves the reply once", async () => {
		await open();
		expect(screen.getByText("Choose an account")).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Account directory" })).toBeNull();
		await openReply();
		expect(screen.getByRole("heading", { name: "Subject 11" })).toBeTruthy();
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		await press(/sender111@/, "Messages");
		expect(screen.getByText("Body of message 111")).toBeTruthy();
		expect(field().value).toBe("Reply 11");
		await write("My reply");
		await press("Save draft");
		expect(hub.requests.filter((line) => line.startsWith("POST"))).toEqual([
			`POST ${DRAFTS}/${id(411)}/revisions`,
		]);
		expect(hub.saves).toMatchObject([{ expectedRev: 1, content: { body: "My reply" } }]);
		expect(screen.getByText("Saved as revision 2 (Owner).")).toBeTruthy();
		expect(field().value).toBe("My reply");
		expect(alerts()).toEqual([]);
	});

	it("sends a search in a body only, and forgets it with the account", async () => {
		const searchField = () => screen.getByLabelText<HTMLInputElement>("Search mail");
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await chooseAccount(/first/);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		fireEvent.change(searchField(), { target: { value: "of message 111" } });
		act(() => vi.advanceTimersByTime(1000));
		vi.useRealTimers();
		await settle();
		expect(hub.saves).toEqual([{ accountId: id(1), query: "of message 111", before: null }]);
		await press(/^Subject 11Body of message 111/, "Search results");
		expect(screen.getByText("Body of message 111")).toBeTruthy();
		expect(screen.queryByText("Body of message 112")).toBeNull();
		expect(field().value).toBe("Reply 11");
		const seen = [...hub.requests, window.location.href, document.title].join("\n");
		expect(seen).not.toMatch(/of(\W|%20)message/);
		expect(hub.requests.filter((line) => line.startsWith("POST"))).toEqual(["POST /api/v1/search"]);
		expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);

		await event("DYTEST-2");
		expect(hub.saves).toHaveLength(2);
		await chooseAccount(/second/);
		expect(searchField().value).toBe("");
		expect(screen.queryByRole("list", { name: "Search results" })).toBeNull();
		await event("DYTEST-3");
		expect(hub.saves).toHaveLength(2);
	});

	it("keeps the owner's text when another revision came first", async () => {
		await open();
		await openReply();
		await write("My reply");
		hub.mail.writeDraft(11, "An agent's reply");
		await press("Save draft");
		expect(screen.getByText(/revision 2 \(Agent\) came first/)).toBeTruthy();
		expect(field().value).toBe("My reply");
		await press("Save my text on top of revision 2");
		expect(screen.getByText("Saved as revision 3 (Owner).")).toBeTruthy();
	});

	it("asks once for a send of the saved reply, which then waits for approval", async () => {
		await open();
		await openReply();
		await write("My reply");
		await press("Ask to send now");
		expect(hub.saves).toEqual([]);
		await press("Save draft");
		await press("Ask to send now");
		await press("Ask to send now");
		expect(hub.saves.slice(1)).toEqual([{ expectedRev: 2, schedule: { kind: "now" } }]);
		const waits = /^Nothing has been sent\. Revision 2 waits for your approval/;
		expect(screen.getByText(waits)).toBeTruthy();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText(waits)).toBeTruthy();
		expect(alerts()).toEqual([]);
	});

	it("discards a reply after a question, and its unsaved text with it", async () => {
		await open();
		await openReply();
		await write("My reply");
		await press("Discard draft");
		expect(question()?.textContent).toMatch(/^Discard this draft\?/);
		expect(hub.saves).toEqual([]);
		await press("Discard the draft");
		expect(hub.requests.at(-1)).toBe(`POST ${DRAFTS}/${id(411)}/discard`);
		expect(hub.saves).toEqual([{ expectedRev: 1 }]);
		expect(screen.getByText("The draft was discarded.")).toBeTruthy();
		expect(field()).toMatchObject({ value: "Reply 11", readOnly: true });
		expect([question(), alerts(), holdsWindow()]).toEqual([null, [], false]);
		await press(/^Subject 12Email/, "Conversations");
		expect(field().value).toBe("Reply 12");
		await press(/^Subject 11Email/, "Conversations");
		expect(screen.getByText("No reply draft")).toBeTruthy();
	});

	it.each([
		[true, "The draft was discarded."],
		[false, "The draft wasn't discarded. You can try again."],
	])("reads back whether a discard without an answer was done: %s", async (done, words) => {
		await open();
		await openReply();
		const { mail } = hub;
		hub.mail = {
			...mail,
			async answer(request) {
				const lost = request.url.endsWith("/discard");
				const value = lost && !done ? undefined : await mail.answer(request);
				if (lost) throw new Error("DYTEST lost answer");
				return value;
			},
		};
		await press("Discard draft");
		await press("Discard the draft");
		expect(screen.getByText(words)).toBeTruthy();
		expect(hub.saves).toEqual([{ expectedRev: 1 }]);
	});

	it.each([
		["offers a chosen time in the owner's time zone", true, "Choose a time"],
		[
			"offers no chosen time while no time zone is saved",
			false,
			"Your time zone isn't known here, so you can't choose a time. Check your settings.",
		],
	])("%s", async (_name, saved, words) => {
		hub.settings = saved;
		await open();
		await openReply();
		expect(screen.getByText(words)).toBeTruthy();
		expect(screen.queryAllByText(/America\/Chicago/).length > 0).toBe(saved);
	});

	it("keeps the open conversation while another view is shown", async () => {
		await open();
		await openReply();
		await view("Settings");
		const before = hub.requests.length;
		await view("Inbox");
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		expect(field().value).toBe("Reply 11");
		expect(hub.requests).toHaveLength(before);
	});

	it("comes back to the place in the list where the owner left it", async () => {
		const list = () => document.querySelector<HTMLElement>(".inbox-panel__viewport");
		await open();
		await chooseAccount(/first/);
		const before = list();
		if (before === null) throw new Error("DYTEST missing list");
		fireEvent.scroll(before, { target: { scrollTop: 100 } });
		await view("Settings");
		await view("Inbox");
		expect(list()).not.toBe(before);
		expect(list()?.scrollTop).toBe(100);
	});

	it("keeps the keyboard at the reply when its draft is gone", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		field().focus();
		const { mail } = hub;
		hub.mail = {
			...mail,
			answer: async (request) =>
				request.url.includes("drafts?")
					? { conversationId: id(11), drafts: [] }
					: mail.answer(request),
		};
		await event("DYTEST-2");
		expect(screen.getByText("No reply draft")).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Reply draft" }));
	});

	/** Conversation 11 gets a newer open draft. Its first one takes this state, or is gone. */
	async function beginNewerReply(state: Draft["state"] | "gone"): Promise<void> {
		const { mail } = hub;
		const first = CurrentDraft.parse(
			await mail.answer(new Request(`${ORIGIN}${DRAFTS}/${id(411)}`)),
		);
		const content = { ...first.revision.content, body: "A newer reply" };
		const newer = {
			draft: { ...first.draft, id: id(511) },
			revision: { ...first.revision, draftId: id(511), content },
		};
		const known = state === "gone" ? [] : [{ ...first, draft: { ...first.draft, state } }];
		const all = [newer, ...known];
		hub.mail = {
			...mail,
			async answer(request) {
				const { pathname } = new URL(request.url);
				if (pathname === DRAFTS)
					return { conversationId: id(11), drafts: all.map(({ draft }) => draft) };
				return (
					all.find(({ draft }) => pathname === `${DRAFTS}/${draft.id}`) ?? mail.answer(request)
				);
			},
		};
	}

	it.each(["sent", "discarded"] as const)(
		"keeps a reply that was %s elsewhere until the owner leaves it",
		async (state) => {
			await open();
			act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
			await openReply();
			await beginNewerReply(state);
			await event("DYTEST-2");
			expect(field().value).toBe("Reply 11");
			expect(screen.getByText(`This draft is ${state} and accepts no new revisions.`)).toBeTruthy();
			await press("Open the other draft");
			expect(field().value).toBe("A newer reply");
		},
	);

	it("keeps the keyboard at the reply when another one takes the place of a gone one", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		field().focus();
		await beginNewerReply("gone");
		await event("DYTEST-2");
		expect(field().value).toBe("A newer reply");
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Reply draft" }));
	});

	it("puts the cursor into the other draft of the conversation once that is there", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await beginNewerReply("open");
		await event("DYTEST-2");
		hub.hold = /drafts\?/;
		screen.getByRole("button", { name: "Open the other draft" }).focus();
		await press("Open the other draft");
		expect(screen.getByText("Loading reply draft")).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Reply draft" }));
		for (const { release } of hub.held) release();
		await settle();
		expect(field().value).toBe("A newer reply");
		expect(document.activeElement).toBe(field());
	});

	it("shows what is open while the accounts are read again", async () => {
		await open();
		await openReply();
		await view("Settings");
		hub.hold = /accounts$/;
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		await view("Inbox");
		expect(screen.queryByText("Loading accounts")).toBeNull();
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		expect(field().value).toBe("Reply 11");
	});

	it("shows what is open when the accounts couldn't be read again", async () => {
		await open();
		await openReply();
		await view("Settings");
		hub.failing = /accounts$/;
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		await view("Inbox");
		expect(alerts()).toContain("The accounts may be out of date.");
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		expect(field().value).toBe("Reply 11");
		hub.failing = undefined;
		await press("Update accounts");
		expect(alerts()).not.toContain("The accounts may be out of date.");
		expect(field().value).toBe("Reply 11");
	});
});

describe("the refresh after an event", () => {
	it("reads each part exactly once", async () => {
		await open();
		await openReply();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		hub.requests.length = 0;
		hub.mail.writeDraft(11, "An agent's reply");
		await event("DYTEST-2");
		expect(hub.requests.toSorted()).toEqual([...ACCOUNTS_AND_SETTINGS, ...INBOX_OF_11].toSorted());
		expect(field().value).toBe("An agent's reply");
		await view("Review");
		hub.requests.length = 0;
		await event("DYTEST-3");
		const review = [`GET ${OUTBOX}?accountId=${id(1)}`, `GET ${SCHEDULING}`];
		expect(hub.requests.toSorted()).toEqual(
			[...ACCOUNTS_AND_SETTINGS, ...INBOX_OF_11, ...review].toSorted(),
		);
		expect(screen.getByText("Live updates current.")).toBeTruthy();
	});

	it.each([
		["conversations", new RegExp(`${CONVERSATIONS}\\?`), "These conversations may be out of date."],
		["messages", /messages$/, "These messages may be out of date."],
		["reply", /drafts/, "The draft couldn't be refreshed. This is what was loaded last."],
	])("waits for the %s, reports a failure and tries it again", async (_part, path, words) => {
		await open();
		await openReply();
		hub.hold = path;
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Refreshing data.")).toBeTruthy();
		hub.hold = undefined;
		hub.failing = path;
		for (const { release } of hub.held) release();
		await settle();
		expect(alerts()).toEqual(expect.arrayContaining(["Live update refresh unavailable.", words]));
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		hub.failing = undefined;
		await press("Retry updates");
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		expect(alerts()).toEqual([]);
	});

	it("lets go of an account that another view leaves", async () => {
		await open();
		await openReply();
		await view("Review");
		await press("second Email");
		hub.requests.length = 0;
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(hub.requests.toSorted()).toEqual(
			[
				...ACCOUNTS_AND_SETTINGS,
				`GET ${OUTBOX}?accountId=${id(2)}`,
				`GET ${SCHEDULING}`,
			].toSorted(),
		);
		await view("Inbox");
		await press(/Subject 21/, "Conversations");
		expect(field().value).toBe("Reply 21");
		hub.requests.length = 0;
		await chooseAccount(/first/);
		await event("DYTEST-2");
		expect(hub.requests.filter((line) => line.includes(id(2)))).toEqual([]);
	});

	it("ends with an account that is gone, also in a hidden view", async () => {
		await open();
		await openReply();
		await view("Review");
		hub.accounts = [2];
		hub.unknown = new RegExp(`accountId=${id(1)}`);
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		expect(screen.getByText("No account chosen.")).toBeTruthy();
		await view("Inbox");
		expect(screen.getByText("Choose an account")).toBeTruthy();
		hub.requests.length = 0;
		await event("DYTEST-2");
		expect(hub.requests.toSorted()).toEqual(ACCOUNTS_AND_SETTINGS);
	});
});

describe("a send that waits while the page hears of no change", () => {
	const waits = /^Nothing has been sent\. Revision 1 waits for your approval/;
	const waited =
		/^When this page last checked, revision 1 waited for your approval .* whether it has been sent since\./;

	afterEach(() => void vi.useRealTimers());

	async function askForSend(): Promise<void> {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await press("Ask to send now");
		expect(screen.getByText(waits)).toBeTruthy();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	}
	/** Ends this many streams in a row, each after the page has opened it again. */
	async function endStreams(count: number): Promise<void> {
		for (let ended = 1; ended <= count; ended++) {
			hub.endStream();
			await settle();
			if (ended < count) act(() => vi.advanceTimersByTime(8000));
		}
	}
	async function hangOpening(): Promise<void> {
		await endStreams(1);
		act(() => vi.advanceTimersByTime(11_000));
	}
	async function failRefresh(): Promise<void> {
		hub.failing = /settings$/;
		await event("DYTEST-2");
		hub.failing = undefined;
	}

	it.each([
		["waits for its next attempt", () => endStreams(1), "Reconnecting live updates."],
		["waits for an attempt that doesn't end", hangOpening, "Live updates paused."],
		["made its last attempt", () => endStreams(8), "Live update connection unavailable."],
		["couldn't refresh", failRefresh, "Live update refresh unavailable."],
	] as const)("isn't denied once the page %s", async (_name, stop, words) => {
		await askForSend();
		await stop();
		expect(screen.getByText(words)).toBeTruthy();
		const before = hub.requests.length;
		hub.mail.putSend(11, "SENT");
		await event("DYTEST-3");
		expect(hub.requests).toHaveLength(before);
		expect(screen.queryByText(waits)).toBeNull();
		expect(screen.getByText(waited)).toBeTruthy();
	});

	it.each([
		["still waits", "PENDING_APPROVAL", waits],
		["went out", "SENT", "This reply was sent."],
	] as const)(
		"is told anew only after a reading that shows that it %s",
		async (_name, state, words) => {
			await askForSend();
			await endStreams(8);
			hub.mail.putSend(11, state);
			hub.hold = /drafts\?/;
			await press("Retry updates");
			expect(screen.getByText("Connecting live updates.")).toBeTruthy();
			expect(screen.getByText(waited)).toBeTruthy();
			act(() => hub.send({ type: "ready", cursor: "DYTEST-2" }));
			await settle();
			expect(screen.getByText("Refreshing data.")).toBeTruthy();
			expect(screen.getByText(waited)).toBeTruthy();
			for (const { release } of hub.held) release();
			await settle();
			expect(screen.getByText(words)).toBeTruthy();
			expect(screen.queryByText(waited)).toBeNull();
		},
	);
});

describe("leaving a reply with text that isn't saved", () => {
	const inbox = "#/inbox";
	const ways: readonly [string, () => Promise<void>, () => void][] = [
		[
			"another conversation",
			() => press(/^Subject 12Email/, "Conversations"),
			() => expect(field().value).toBe("Reply 12"),
		],
		[
			"the way back to the list",
			() => press("Back to inbox"),
			() => expect(screen.getByText("Choose a conversation")).toBeTruthy(),
		],
		[
			"another account",
			() => chooseAccount(/second/),
			() => expect(screen.getByRole("button", { name: /Subject 21/ })).toBeTruthy(),
		],
		["another view", () => view("Review"), () => expect(shownView()).toBe("Review")],
		[
			"the browser's way back",
			async () => window.history.back(),
			() => expect(shownView()).toBe("Settings"),
		],
		[
			"a typed address",
			async () => {
				window.location.hash = "#/review";
			},
			() => expect(shownView()).toBe("Review"),
		],
		[
			"a typed address without a view",
			async () => {
				window.location.hash = "#/nowhere";
			},
			() => expect(screen.getByText("View unavailable.")).toBeTruthy(),
		],
	];

	it.each(ways)("asks on %s, and stays or goes as the owner says", async (_way, go, arrived) => {
		await open("#/settings");
		await view("Inbox");
		await openReply();
		await write("My reply");
		// Refused twice, the way out still leads to the same place.
		for (const answer of [
			"Stay and keep my text",
			"Stay and keep my text",
			"Leave and drop my text",
		]) {
			expect(question()).toBeNull();
			await act(go);
			await waitFor(() => expect(question()).not.toBeNull());
			expect(field().value).toBe("My reply");
			await press(answer);
			if (answer.startsWith("Leave")) break;
			expect(field().value).toBe("My reply");
			expect(screen.getByRole("heading", { name: "Subject 11" })).toBeTruthy();
			expect([shownView(), window.location.hash]).toEqual(["Inbox", inbox]);
		}
		await waitFor(arrived);
		expect(question()).toBeNull();
		expect(hub.saves).toEqual([]);
		if (shownView() !== "Inbox" || window.location.hash !== inbox) await view("Inbox");
		await chooseAccount(/first/);
		await press(/^Subject 11Email/, "Conversations");
		expect(field().value).toBe("Reply 11");
	});

	it("doesn't ask for the conversation, account or view that is already open", async () => {
		await open();
		await openReply();
		await write("My reply");
		await press(/^Subject 11Email/, "Conversations");
		await chooseAccount(/first/);
		await view("Inbox");
		expect(question()).toBeNull();
		expect(field().value).toBe("My reply");
	});

	it("goes on by itself when the running save ends", async () => {
		await open();
		await openReply();
		await write("My reply");
		hub.hold = /revisions$/;
		await press("Save draft");
		await view("Settings");
		expect(question()).not.toBeNull();
		for (const { release } of hub.held) release();
		await settle();
		expect(shownView()).toBe("Settings");
		await view("Inbox");
		expect(field().value).toBe("My reply");
	});

	it("follows the last of several address changes", async () => {
		await open("#/review");
		await view("Settings");
		await view("Inbox");
		await openReply();
		await write("My reply");
		for (const address of ["#/settings", "#/review"]) {
			act(() => window.history.back());
			await waitFor(() => expect(window.location.hash).toBe(address));
			await settle();
			expect(question()).not.toBeNull();
			expect(shownView()).toBe("Inbox");
		}
		await press("Leave and drop my text");
		await waitFor(() => expect(shownView()).toBe("Review"));
		expect(window.location.hash).toBe("#/review");
	});

	it("takes the question back when the browser returns to the inbox", async () => {
		await open("#/settings");
		await view("Inbox");
		await openReply();
		await write("My reply");
		act(() => window.history.back());
		await waitFor(() => expect(question()).not.toBeNull());
		act(() => window.history.forward());
		await waitFor(() => expect(question()).toBeNull());
		expect(window.location.hash).toBe(inbox);
		expect(field().value).toBe("My reply");
	});
});

describe("closing the window with a reply that isn't saved", () => {
	it("is asked about only while there is unsaved text", async () => {
		await open();
		await openReply();
		expect(holdsWindow()).toBe(false);
		await write("My reply");
		expect(holdsWindow()).toBe(true);
		await write("Reply 11");
		expect(holdsWindow()).toBe(false);
		await write("My reply");
		hub.hold = /revisions$/;
		await press("Save draft");
		expect(holdsWindow()).toBe(true);
		for (const { release } of hub.held) release();
		await settle();
		expect(holdsWindow()).toBe(false);
	});
});

describe("text whose reply left the screen", () => {
	const gone =
		"The account of this reply is gone, so your text can't be saved there any more. Copy it if you still need it.";
	const closed =
		"This text isn't saved yet. Go back to its reply to save it, or copy it from here.";
	const lost = "Your text isn't saved. If you drop it, it's lost.";
	const drops = () => screen.queryAllByRole<HTMLButtonElement>("button", { name: /^Drop / });
	/** The nth click in a row at the place of this button. */
	async function click(button: HTMLElement | undefined, detail: number): Promise<void> {
		if (button === undefined) throw new Error("DYTEST missing button");
		fireEvent.click(button, { detail });
		await settle();
	}
	async function loseAccounts(...left: number[]): Promise<void> {
		hub.accounts = left;
		await event(`DYTEST-${10 - left.length}`);
	}

	it("stays to be copied when the account goes away, until the owner drops it", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await write("My reply");
		field().focus();
		await loseAccounts(2);
		expect(screen.queryByLabelText("Draft body")).toBeNull();
		expect(alerts()).toEqual([gone]);
		expect([leftText(11)?.value, leftText(11)?.readOnly]).toEqual(["My reply", true]);
		expect(document.activeElement).toBe(leftText(11));
		await view("Settings");
		expect(leftText(11)?.value).toBe("My reply");
		expect(holdsWindow()).toBe(true);
		const drop = screen.getByRole("button", { name: "Drop this text" });
		drop.focus();
		await press("Drop this text");
		expect(alerts()).toEqual([gone, lost]);
		expect(leftText(11)?.value).toBe("My reply");
		// The key that opened the question answers it with keeping the text.
		expect(document.activeElement).toBe(drop);
		expect(drop.textContent).toBe("Keep my text");
		await press("Keep my text");
		expect(alerts()).toEqual([gone]);
		expect([leftText(11)?.value, drops().length]).toEqual(["My reply", 1]);
		await press("Drop this text");
		screen.getByRole("button", { name: "Drop my text" }).focus();
		await press("Drop my text");
		expect(leftText(11)).toBeNull();
		expect(holdsWindow()).toBe(false);
		expect(document.activeElement?.className).toBe("application");
		expect(hub.saves).toEqual([]);
	});

	async function leaveTwo(): Promise<void> {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await write("My reply");
		await loseAccounts(2);
		await chooseAccount(/second/);
		await press(/Subject 21/, "Conversations");
		await write("Another reply");
		screen.getByRole("button", { name: "Inbox" }).focus();
		await loseAccounts();
	}

	it("is listed for every reply, and the keyboard goes on with the next one", async () => {
		await leaveTwo();
		expect(alerts()).toEqual([gone, gone]);
		expect(document.activeElement?.textContent).toBe("Inbox");
		await click(drops()[0], 0);
		const drop = screen.getByRole("button", { name: "Drop my text" });
		drop.focus();
		await click(drop, 0);
		expect([leftText(11), leftText(21)?.value]).toEqual([null, "Another reply"]);
		expect(document.activeElement).toBe(leftText(21));
		expect(holdsWindow()).toBe(true);
	});

	it("isn't dropped by a double click, neither the text itself nor the next one", async () => {
		await leaveTwo();
		await click(drops()[0], 1);
		for (const button of screen.getAllByRole("button", { name: /my text$/ }))
			await click(button, 2);
		expect([leftText(11)?.value, leftText(21)?.value]).toEqual(["My reply", "Another reply"]);
		expect(alerts()).toEqual([gone, lost, gone]);
		await click(screen.getByRole("button", { name: "Drop my text" }), 1);
		await click(drops()[0], 2);
		expect(leftText(11)).toBeNull();
		expect(alerts()).toEqual([gone]);
	});

	it("names its account, also at its buttons", async () => {
		await leaveTwo();
		const names = [
			"Your unsaved text for Re: Subject 11, account first",
			"Your unsaved text for Re: Subject 21, account second",
		];
		expect(names.map((name) => screen.getByLabelText<HTMLTextAreaElement>(name).value)).toEqual([
			"My reply",
			"Another reply",
		]);
		await click(drops()[0], 0);
		const described = screen
			.getAllByRole("button", { name: /^(Drop|Keep) / })
			.map((button) => document.getElementById(button.getAttribute("aria-describedby") ?? ""));
		expect(described.map((label) => label?.textContent)).toEqual([names[0], names[0], names[1]]);
	});

	it("gets the keyboard from the question that the lost account takes away", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await write("My reply");
		await press(/^Subject 12Email/, "Conversations");
		expect(question()).not.toBeNull();
		screen.getByRole("button", { name: "Stay and keep my text" }).focus();
		await loseAccounts(2);
		expect(question()).toBeNull();
		expect(leftText(11)?.value).toBe("My reply");
		expect(document.activeElement).toBe(leftText(11));
	});

	it("is listed while its conversation can't be shown, and then nothing asks", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		await write("My reply");
		field().focus();
		hub.unknown = /conversations|drafts/;
		hub.failing = /accounts$/;
		await event("DYTEST-2");
		expect(screen.queryByLabelText("Draft body")).toBeNull();
		expect(alerts()).toEqual(expect.arrayContaining([closed, "Conversations unavailable"]));
		expect(leftText(11)?.value).toBe("My reply");
		expect(document.activeElement?.textContent).toBe("firstEmail");
		await chooseAccount(/second/);
		expect(question()).toBeNull();
		expect(leftText(11)?.value).toBe("My reply");
		hub.unknown = undefined;
		hub.failing = undefined;
		await openReply();
		expect(field().value).toBe("My reply");
		expect(leftText(11)).toBeNull();
	});

	it("blocks nothing when a key comes in the moment of leaving, and comes back", async () => {
		await open();
		await openReply();
		act(() => {
			fireEvent.click(screen.getByRole("button", { name: "Settings" }));
			fireEvent.change(field(), { target: { value: "A late key" } });
		});
		await settle();
		expect(shownView()).toBe("Settings");
		expect(holdsWindow()).toBe(true);
		expect([alerts(), leftText(11)?.value]).toEqual([[closed], "A late key"]);
		await view("Review");
		expect(shownView()).toBe("Review");
		act(() => {
			window.location.hash = "#/settings";
		});
		await waitFor(() => expect(shownView()).toBe("Settings"));
		await view("Inbox");
		expect(field().value).toBe("A late key");
		expect([question(), leftText(11)]).toEqual([null, null]);
	});

	it("blocks nothing at an address without a view", async () => {
		await open();
		await openReply();
		await act(async () => {
			const left = new Promise((done) => {
				window.addEventListener("hashchange", done, { once: true });
			});
			window.location.hash = "#/nowhere";
			await left;
			fireEvent.change(field(), { target: { value: "A late key" } });
		});
		await settle();
		expect(screen.getByText("View unavailable.")).toBeTruthy();
		expect(leftText(11)?.value).toBe("A late key");
		await view("Settings");
		expect(shownView()).toBe("Settings");
		await view("Inbox");
		expect(field().value).toBe("A late key");
	});

	it("isn't called lost while its account can be on another page of the directory", async () => {
		await open();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await openReply();
		act(() => {
			fireEvent.click(screen.getByRole("button", { name: "Settings" }));
			fireEvent.change(field(), { target: { value: "A late key" } });
		});
		await settle();
		hub.accounts = [2];
		hub.nextAccounts = id(2);
		await event("DYTEST-2");
		expect(screen.getByText("Accounts on this page: 1")).toBeTruthy();
		expect(alerts()).toEqual([closed]);
		hub.nextAccounts = null;
		await press("Next page");
		expect(screen.getByText("End of account directory.")).toBeTruthy();
		expect(alerts()).toEqual([closed]);
		// A directory of one page has every account.
		await press("First page");
		expect(alerts()).toEqual([gone]);
		expect(leftText(11)?.value).toBe("A late key");
	});

	it("can be gone on with after another account was chosen elsewhere", async () => {
		await open();
		await openReply();
		act(() => {
			fireEvent.click(screen.getByRole("button", { name: "Settings" }));
			fireEvent.change(field(), { target: { value: "A late key" } });
		});
		await settle();
		await press("second Email");
		expect(alerts()).toEqual([closed]);
		expect(leftText(11)?.value).toBe("A late key");
		await view("Inbox");
		await openReply();
		expect(field().value).toBe("A late key");
		expect(leftText(11)).toBeNull();
		await press("Save draft");
		expect(hub.saves).toMatchObject([{ expectedRev: 1, content: { body: "A late key" } }]);
		expect(holdsWindow()).toBe(false);
	});
});

describe("a hub that is older than the page", () => {
	const older = (what: string) => `If this stays, update your hub. An older one ${what}.`;

	it("is named in each view and breaks neither the settings nor the live updates", async () => {
		hub.unknown = /conversations|messages|drafts|outbox|scheduling/;
		await open();
		await chooseAccount(/first/);
		expect(alerts()).toEqual(["Conversations unavailable"]);
		expect(screen.getByText(older("can't show conversations"))).toBeTruthy();
		expect(screen.queryByText(/no messages yet/)).toBeNull();
		await view("Review");
		expect(screen.getByText("Approval queue could not be loaded.")).toBeTruthy();
		expect(screen.getByText(older("can't show proposals"))).toBeTruthy();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		await view("Settings");
		expect(screen.getByLabelText("Owner time zone")).toBeTruthy();
		expect(alerts()).toEqual([]);
		hub.unknown = undefined;
		await event("DYTEST-2");
		await view("Inbox");
		await press(/^Subject 11Email/, "Conversations");
		expect(field().value).toBe("Reply 11");
	});

	it("shows the mail that it knows without the reply and the scheduling status", async () => {
		hub.unknown = /drafts|scheduling/;
		await open();
		await openReply();
		expect(screen.getByText("Body of message 112")).toBeTruthy();
		expect(alerts()).toEqual(["Reply draft unavailable"]);
		expect(screen.getByText(older("can't show reply drafts"))).toBeTruthy();
		await view("Review");
		expect(screen.getByText("No proposals awaiting approval")).toBeTruthy();
		expect(alerts()).toEqual(["The scheduling status couldn't be loaded."]);
		expect(screen.getByText(older("doesn't report it"))).toBeTruthy();
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
	});
});

describe("the review of the application", () => {
	const words = { accountId: id(1) };

	it("shows the chosen account's proposals in the owner's time zone", async () => {
		hub.proposals = [proposal(702, { state: "SENT" }, words), proposal(701, {}, words)];
		await open("#/review");
		expect(hub.requests.toSorted()).toEqual(ACCOUNTS_AND_SETTINGS);
		await press("first Email");
		// The page checks the proposal's hash first, and the platform does that off the main thread.
		expect(await screen.findByText("Subject 701", {}, { timeout: 20_000 })).toBeTruthy();
		expect(screen.getAllByText(/\(America\/Chicago\)$/).length).toBeGreaterThan(0);
		expect(hub.requests).toContain(`GET /device/v1/outbox/${id(701)}/snapshot`);
	});

	it("says that times are in UTC while no time zone is saved", async () => {
		hub.settings = false;
		hub.proposals = [proposal(702, { state: "SENT" }, words)];
		await open("#/review");
		await press("first Email");
		expect(
			screen.getByText(
				"Your time zone isn't known here, so times are shown in UTC. Check your settings.",
			),
		).toBeTruthy();
		expect(screen.getAllByText(/\(UTC\)$/).length).toBeGreaterThan(0);
	});
});

describe("closing the application with its mail", () => {
	it("aborts what is open, waits for it and starts nothing more", async () => {
		await open();
		await openReply();
		hub.hold = /./;
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		// The reply's own three reads follow each other, so only the first one is open.
		expect(hub.held.map(({ line }) => line).toSorted()).toEqual(
			[...ACCOUNTS_AND_SETTINGS, INBOX_OF_11[0], INBOX_OF_11[1], INBOX_OF_11[3]].toSorted(),
		);
		const before = hub.requests.length;
		let ended = false;
		act(() => {
			void application.close().then(() => {
				ended = true;
			});
		});
		expect(hub.held.every(({ signal }) => signal.aborted)).toBe(true);
		expect(hub.closes).toBe(1);
		hub.endStream();
		const last = hub.held.pop();
		for (const { release } of hub.held) release();
		await settle();
		expect(ended).toBe(false);
		last?.release();
		await settle();
		expect(ended).toBe(true);
		expect(hub.requests).toHaveLength(before);
	});

	const saveReply = async () => {
		await openReply();
		await write("My reply");
		await press("Save draft");
	};
	const reviewFirst = async () => {
		await view("Review");
		await press("first Email");
	};
	const askForSend = async () => {
		await openReply();
		await press("Ask to send now");
	};
	const discardReply = async () => {
		await openReply();
		await press("Discard draft");
		await press("Discard the draft");
	};
	it.each([
		["the conversations", /conversations\?/, () => chooseAccount(/first/), 1],
		["the messages", /messages$/, openReply, 1],
		["the reply", /drafts\?/, openReply, 1],
		["a save of the reply", /revisions$/, saveReply, 1],
		["the review", /outbox|scheduling/, reviewFirst, 2],
		["a request for a send", /send-requests$/, askForSend, 1],
		["a request to discard the reply", /discard$/, discardReply, 1],
	])("aborts %s that a part still asks for, and waits", async (_what, path, start, count) => {
		await open();
		hub.hold = path;
		await start();
		const before = hub.requests.length;
		let ended = false;
		act(() => {
			void application.close().then(() => {
				ended = true;
			});
		});
		hub.endStream();
		expect(hub.held.map(({ signal }) => signal.aborted)).toEqual(Array(count).fill(true));
		await settle();
		expect(ended).toBe(false);
		for (const { release } of hub.held) release();
		await settle();
		expect(ended).toBe(true);
		expect(hub.requests).toHaveLength(before);
	});

	it("leaves the address alone when it ends during a question", async () => {
		await open("#/settings");
		await view("Inbox");
		await openReply();
		await write("My reply");
		act(() => window.history.back());
		await waitFor(() => expect(question()).not.toBeNull());
		const entries = window.history.length;
		await act(async () => {
			const closing = application.close();
			hub.endStream();
			await closing;
		});
		await settle();
		expect([window.location.hash, window.history.length]).toEqual(["#/settings", entries]);
	});
});

describe("a directory with several pages", () => {
	it("says so in the inbox and keeps the chosen account", async () => {
		hub.nextAccounts = id(2);
		await open();
		const note = "Not all accounts are listed here. The settings have the other pages.";
		expect(screen.getByText(note)).toBeTruthy();
		await chooseAccount(/first/);
		hub.accounts = [2];
		act(() => hub.send({ type: "ready", cursor: "DYTEST-1" }));
		await settle();
		const names = within(screen.getByRole("list", { name: "Accounts" })).getAllByRole("button");
		expect(names.map(({ textContent }) => textContent)).toEqual(["firstEmail", "secondEmail"]);
		expect(names[0]?.getAttribute("aria-current")).toBe("true");
		expect(screen.getByText(note)).toBeTruthy();
	});
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ApplicationExtension,
	ExtendedApplication,
} from "../../src/app/mount-application.tsx";
import { createSendApprovals, type SendApprovals } from "../../src/approvals/send-approvals.ts";
import {
	createDesktopPlatform,
	type DesktopPlatform,
	DesktopPlatformError,
} from "../../src/desktop/desktop-platform.ts";
import { createDesktopViews } from "../../src/desktop/desktop-views.tsx";
import type { OwnerSettingsState } from "../../src/settings/settings-state.ts";
import { current, proposal } from "../composer/draft-fixtures.ts";
import { page, send, ulid } from "../desktop-scheduling/sends-fixture.ts";
import {
	device,
	devicePage,
	type FakeBridge,
	fakeBridge,
	reply,
	settings,
	status,
} from "./desktop-fixtures.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
});

const LIST = "/api/v1/scheduling/outbox";
const NOT_OFFERED =
	"Your hub doesn't show its scheduled messages to this app yet. There may be some all the same.";
const ready: OwnerSettingsState = {
	status: "ready",
	submission: "idle",
	editor: { value: settings, onEdit() {} },
};
let bridge: FakeBridge;
let platform: DesktopPlatform;
let views: ApplicationExtension;
let approvals: SendApprovals;
let lists: string[];
let list: (request: Request) => Promise<Response>;
let ownerSettings: OwnerSettingsState;
let notify: () => void;
const reread = vi.fn<(signal: AbortSignal) => Promise<void>>();
const showDraft = vi.fn<ExtendedApplication["showDraft"]>();

const json = (value: unknown, code = 200): Response =>
	new Response(JSON.stringify(value), {
		status: code,
		headers: { "content-type": "application/json" },
	});
async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 8; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
async function show(view: "scheduled" | "hub"): Promise<() => void> {
	const component = views.views.find((each) => each.view === view)?.component;
	if (component === undefined) throw new Error("DYTEST no such view");
	const { unmount } = render(createElement(StrictMode, null, createElement(component)));
	await settle();
	return unmount;
}
async function refetch(signal = new AbortController().signal): Promise<string> {
	let result = "";
	await act(async () => {
		result = await views.refetch(signal).then(
			() => "done",
			(error: unknown) => (error instanceof Error ? error.message : "DYTEST"),
		);
	});
	return result;
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	bridge = fakeBridge(({ operation }) =>
		operation === "status" ? reply(status) : reply(devicePage([device(1)])),
	);
	lists = [];
	list = async () => json(page([send(1)]));
	const native = createDesktopPlatform(bridge);
	platform = {
		...native,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (!pathname.startsWith("/api/v1/scheduling/")) return native.fetch(request);
			lists.push(`${request.method} ${pathname}`);
			return list(request);
		},
	};
	ownerSettings = ready;
	notify = () => {};
	reread.mockReset().mockResolvedValue();
	showDraft.mockReset().mockResolvedValue(true);
	approvals = createSendApprovals({
		client: { cancelOutboxItem: () => Promise.reject(new Error("DYTEST unused")) },
		openReview: () => views.openReview,
		onNews: () => {},
	});
	views = createDesktopViews(platform, {
		approvals,
		showDraft,
		ownerSettings: {
			getSnapshot: () => ownerSettings,
			subscribe(listener) {
				notify = listener;
				return () => {};
			},
			refetch: reread,
		},
	});
});
afterEach(async () => {
	cleanup();
	await Promise.all([views.close(), approvals.close()]);
	await platform.close();
	vi.unstubAllGlobals();
});

describe("the scheduled messages", () => {
	it("lists them with everything that the owner can do", async () => {
		await show("scheduled");
		expect(lists).toEqual([`GET ${LIST}`]);
		expect(screen.getByRole("heading", { name: "dytest-1@example.invalid" })).toBeTruthy();
		for (const name of ["Cancel and return to draft", "Reschedule", "Send now"])
			expect(screen.getByRole("button", { name })).toBeTruthy();
	});

	it("calls the list empty only when the hub said so", async () => {
		list = async () => json(page([]));
		await show("scheduled");
		expect(screen.getByText("No scheduled messages.")).toBeTruthy();
	});

	it.each([
		["the hub", async () => json({ code: "NOT_FOUND" }, 404)],
		["the app", () => Promise.reject(new DesktopPlatformError("NOT_FOUND"))],
		["this page", () => Promise.reject(new DesktopPlatformError("INVALID_REQUEST"))],
	])("names a list that %s doesn't offer and shows it once it does", async (_name, refused) => {
		const offered = list;
		list = refused;
		await show("scheduled");
		expect(screen.getByRole("alert").textContent).toBe(NOT_OFFERED);
		expect(document.body.textContent).not.toContain("No scheduled messages");
		expect(await refetch()).toBe("done");
		list = offered;
		fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
		await settle();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("heading", { name: "dytest-1@example.invalid" })).toBeTruthy();
	});

	it("doesn't take a lost connection for a list that isn't offered", async () => {
		list = () => Promise.reject(new Error("DYTEST private"));
		await show("scheduled");
		expect(screen.getByRole("alert").textContent).toBe(
			"Your scheduled messages couldn't be loaded.",
		);
		expect(await refetch()).toBe("Desktop refresh unavailable");
	});

	it("rereads the list with a live update only while it is shown", async () => {
		expect(await refetch()).toBe("done");
		expect(lists).toEqual([]);
		const hide = await show("scheduled");
		expect(await refetch()).toBe("done");
		expect(lists).toHaveLength(2);
		hide();
		expect(await refetch()).toBe("done");
		expect(lists).toHaveLength(2);
		list = async () => json(page([send(2)]));
		await show("scheduled");
		expect(screen.getByRole("heading", { name: "dytest-2@example.invalid" })).toBeTruthy();
	});

	it("waits for the owner's time zone and offers a way out when it can't be loaded", async () => {
		const retry = vi.fn();
		ownerSettings = { status: "loading" };
		await show("scheduled");
		expect(screen.getByRole("status").textContent).toBe("Loading your time zone.");
		expect(lists).toEqual([]);
		ownerSettings = { status: "error", retry };
		act(() => notify());
		expect(screen.getByRole("alert").textContent).toMatch(/time zone couldn't be loaded/);
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(retry).toHaveBeenCalledOnce();
		ownerSettings = ready;
		act(() => notify());
		await settle();
		expect(screen.getByRole("heading", { name: "dytest-1@example.invalid" })).toBeTruthy();
	});
});

describe("a new approval", () => {
	const DRAFT = ulid(5001);
	const asked = proposal(70, "PENDING_APPROVAL", {
		accountId: ulid(9001),
		draftId: DRAFT,
		rev: 4,
	});
	const press = async (name: string): Promise<void> => {
		fireEvent.click(screen.getByRole("button", { name }));
		// One press can bring four answers after each other.
		for (let answer = 0; answer < 4; answer++) await settle();
	};
	const report = () => document.querySelector("[data-action-status]")?.textContent;

	/** Asks to send the listed message now. The hub has cancelled its schedule by then. */
	async function sendNow(answer: unknown, code = 200): Promise<void> {
		list = async ({ method, url }) =>
			method === "GET"
				? json(page([send(1)]))
				: json({
						outboxId: new URL(url).pathname.split("/").at(-2),
						outcome: "cancelled",
						state: "CANCELLED",
						stateReason: null,
					});
		bridge.answer = ({ operation }) =>
			operation === "requestDraftSend"
				? reply(answer, code)
				: reply(operation === "getOutboxItem" ? asked : status);
		await show("scheduled");
		await press("Send now");
		await press("Continue to approval");
	}

	it("is asked for after the schedule is cancelled, and opens the window for that send", async () => {
		await sendNow({ kind: "waiting", item: asked });
		expect(lists).toEqual([`GET ${LIST}`, `POST ${LIST}/${ulid(1)}/cancel`, `GET ${LIST}`]);
		const [request] = bridge.calls.filter(({ call }) => call.operation === "requestDraftSend");
		expect(request?.call.id).toBe(DRAFT);
		expect(JSON.parse(new TextDecoder().decode(request?.call.body ?? undefined))).toEqual({
			expectedRev: 4,
			schedule: { kind: "now" },
		});
		expect(bridge.reviews).toEqual([{ kind: "send", ids: [asked.id] }]);
		expect(report()).toContain("is a draft again. It goes out only after you approve it.");
		expect(report()).toContain("The trusted window opened.");
	});

	it("still waits when the window didn't open, and the window can be opened again", async () => {
		bridge.review = () => "PANEL_BUSY";
		await sendNow({ kind: "waiting", item: asked });
		expect(report()).toContain("is a draft again. It goes out only after you approve it.");
		expect(report()).toContain("The trusted window is busy with something else.");
		bridge.review = () => "opened";
		await press("Open the trusted window");
		expect(bridge.reviews).toHaveLength(2);
		expect(report()).toContain("The trusted window opened.");
	});

	it.each([
		[
			"a newer draft",
			{
				kind: "conflict",
				current: current(5, "Newer", "owner", { id: DRAFT, accountId: ulid(9001) }),
			},
			200,
			/The draft was changed after you planned this message/,
		],
		[
			"a refusal",
			{ kind: "refused", reason: "ACCOUNT_READ_ONLY" },
			200,
			/this account was only allowed to read/,
		],
		["an error that changed nothing", { code: "FORBIDDEN" }, 403, /The hub refused to prepare it/],
		[
			"an error that leaves it open",
			{ code: "INTERNAL_ERROR" },
			500,
			/it isn't clear whether it took the new request/,
		],
	])("opens no window after %s, and leads to the draft", async (_name, answer, code, words) => {
		await sendNow(answer, code);
		expect(bridge.reviews).toEqual([]);
		expect(report()).toMatch(words);
		await press("Open the draft");
		expect(showDraft).toHaveBeenCalledExactlyOnceWith(DRAFT);
		expect(screen.queryByText(/The draft couldn't be opened from here/)).toBeNull();
		showDraft.mockResolvedValue(false);
		await press("Open the draft");
		expect(
			screen.getByText(
				"The draft couldn't be opened from here. Look for its conversation in the inbox.",
			),
		).toBeTruthy();
	});
});

describe("the trusted window", () => {
	const open = (code: string) => {
		bridge.review = () => code;
		return views.openReview?.({ kind: "send", ids: [ulid(1)] }, new AbortController().signal);
	};

	it.each([
		["opened", "opened", null],
		["PANEL_BUSY", "BUSY", "PANEL_BUSY"],
		["DEVICE_NOT_CONFIRMED", "UNCONFIRMED", "DEVICE_NOT_CONFIRMED"],
		["DEVICE_CAPABILITY_MISSING", "FORBIDDEN", "DEVICE_CAPABILITY_MISSING"],
		["NOT_FOUND", "STALE", "NOT_FOUND"],
		["OPERATION_MISMATCH", "INVALID", "OPERATION_MISMATCH"],
		["REVIEW_ID_INVALID", "UNAVAILABLE", "REVIEW_ID_INVALID"],
		["HUB_NOT_READY", "UNAVAILABLE", "HUB_NOT_READY"],
		// These the open window shows itself.
		["REVIEW_NOT_FOUND", "explained", null],
		["REVIEW_NOT_PERMITTED", "explained", null],
		["REVIEW_EXPIRED", "explained", null],
	])("answers %s with %s", async (native, wanted, code) => {
		expect(await open(native)).toMatchObject({ status: wanted, code });
	});

	it("gives the app's own words for what helps, and none for a code without them", async () => {
		expect((await open("HUB_NOT_READY"))?.help).toMatch(/^DraftYak isn't connected to your hub/);
		expect((await open("DYTEST_UNKNOWN"))?.help).toBeUndefined();
	});
});

describe("this hub", () => {
	it("reads the hub only while its view is shown", async () => {
		expect(await refetch()).toBe("done");
		expect(bridge.calls).toEqual([]);
		const hide = await show("hub");
		expect(screen.getByRole("heading", { name: "dytest-desktop-1" })).toBeTruthy();
		const before = bridge.calls.length;
		expect(await refetch()).toBe("done");
		expect(bridge.calls.length).toBe(before + 2);
		hide();
		expect(await refetch()).toBe("done");
		expect(bridge.calls.length).toBe(before + 2);
	});

	it.each([
		["a saved time zone", () => reply({ ...settings, zone: "Europe/Paris" })],
		["a save without an answer", () => Promise.reject(new Error("DYTEST private"))],
	])("has the settings read again after %s, which they may still have", async (_name, save) => {
		bridge.answer = ({ operation }) => {
			if (operation === "putOwnerSettings") return save();
			return reply(operation === "getOwnerSettings" ? settings : status);
		};
		reread.mockRejectedValue(new Error("DYTEST private"));
		await show("hub");
		fireEvent.click(screen.getByRole("button", { name: "Time zone" }));
		await settle();
		fireEvent.change(screen.getByRole("combobox", { name: "Owner time zone" }), {
			target: { value: "Europe/Paris" },
		});
		expect(reread).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Save time zone" }));
		await settle();
		expect(bridge.calls.map(({ call }) => call.operation)).toContain("putOwnerSettings");
		expect(reread).toHaveBeenCalledOnce();
	});

	it.each([
		[403, "FORBIDDEN", "done"],
		[404, "NOT_FOUND", "done"],
		[503, "UNAVAILABLE", "Desktop refresh unavailable"],
	])("after an answer %i %s ends a refresh as %s", async (code, name, result) => {
		await show("hub");
		bridge.answer = ({ operation }) =>
			operation === "status" ? reply(status) : reply({ code: name }, code);
		expect(await refetch()).toBe(result);
		expect(screen.getByRole("alert")).toBeTruthy();
	});

	it("goes on with a hub that has no signed plugins, but not without a hub", async () => {
		let answers = true;
		bridge.answer = ({ operation }) => {
			if (operation === "status") return reply(status);
			if (answers) return reply({ code: "UNAVAILABLE" }, 503);
			throw new Error("DYTEST private");
		};
		await show("hub");
		fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
		await settle();
		expect(await refetch()).toBe("done");
		expect(screen.getByRole("alert").textContent).toContain(
			"This hub does not provide this information yet.",
		);
		answers = false;
		expect(await refetch()).toBe("Desktop refresh unavailable");
		expect(screen.getByRole("alert").textContent).toContain("The hub is not available.");
	});
});

it("aborts and joins its own requests when it closes", async () => {
	const signals: AbortSignal[] = [];
	const held = Promise.withResolvers<Response>();
	list = (request) => {
		signals.push(request.signal);
		return held.promise;
	};
	await show("scheduled");
	const closed = vi.fn();
	const closing = views.close().then(closed);
	await settle();
	expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
	expect(closed).not.toHaveBeenCalled();
	held.resolve(json(page([])));
	await closing;
	expect(await refetch()).toBe("Desktop refresh unavailable");
});

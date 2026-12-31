// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopScreens } from "../../src/desktop/DesktopScreens.tsx";
import {
	GMAIL_FLOW_CLEANUPS,
	GMAIL_FLOW_PHASES,
	GMAIL_FLOW_REASONS,
	type GmailFlowStatus,
	isRunning,
	type MailboxRecord,
} from "../../src/gmail-connection/gmail-records.ts";
import {
	ACCOUNT_STATES,
	CLEANUPS,
	END_AT_GOOGLE,
	END_REPLACED_AT_GOOGLE,
	PHASES,
	REASONS,
	REPLACED_CLEANUPS,
	STALLED,
} from "../../src/gmail-connection/gmail-texts.ts";
import {
	accountPage,
	closeDesktopFixtures,
	type DesktopFixture,
	desktopFixture,
	gmailFlow,
	id,
	mailbox,
	mailboxPage,
	mailRecord,
	reply,
	status,
	without,
} from "../desktop/desktop-fixtures.ts";

// jsdom has no layout, so it leaves this out.
HTMLElement.prototype.scrollIntoView = () => {};

const region = (): HTMLElement => screen.getByRole("region", { name: "Accounts" });
const button = (name: string | RegExp): HTMLElement => screen.getByRole("button", { name });
const missing = (name: string | RegExp): boolean => screen.queryByRole("button", { name }) === null;
const heading = (name: string): HTMLElement => screen.getByRole("heading", { level: 3, name });
const said = (): string => region().textContent ?? "";
const press = (name: string | RegExp): void => {
	const control = button(name);
	act(() => control.focus());
	fireEvent.click(control);
};

/** As the mouse does in WebKit, which gives the pressed button no focus. */
const click = (name: string | RegExp, detail = 1): void => {
	act(() => (document.activeElement as HTMLElement | null)?.blur());
	fireEvent.click(button(name), { detail });
};

/** Whether the first and the second press of a double click may take the focus. */
const focuses = (name: string): boolean[] =>
	[1, 2].map((detail) => fireEvent.mouseDown(button(name), { detail }));

async function open(change: (input: DesktopFixture) => void = () => {}): Promise<DesktopFixture> {
	const input = desktopFixture();
	change(input);
	render(createElement(DesktopScreens, { controller: input.controller }));
	fireEvent.click(button("Accounts"));
	await waitFor(() => expect(input.controller.getSnapshot().status).toMatch(/ready|failed/));
	return input;
}
async function refresh(input: DesktopFixture): Promise<void> {
	await act(() => input.controller.refetch(new AbortController().signal).catch(() => {}));
}
function row(name: string): HTMLElement {
	const item = heading(name).closest("li");
	if (item === null) throw new Error("DYTEST no row");
	return item;
}
function type(label: string | RegExp, value: string): void {
	const field = screen.getByLabelText<HTMLInputElement>(label);
	act(() => field.focus());
	fireEvent.change(field, { target: { value } });
}
const typed = (label: string | RegExp): string =>
	screen.getByLabelText<HTMLInputElement>(label).value;
const DAYS = "Days of history";
const NAME = /Name for the account/;
/** Goes through the choices for a new mailbox and stops at the disclosure. */
function choose({ days = "45", alias = "dytest-new", app = "In testing" } = {}): void {
	press("Add a Gmail mailbox");
	fireEvent.click(screen.getByLabelText("Read-only"));
	press("Continue");
	type(DAYS, days);
	type(NAME, alias);
	press("Continue");
	fireEvent.click(screen.getByLabelText(app));
	press("Continue");
}
const sent = (input: DesktopFixture, operation: string): unknown[] =>
	input.bridge.calls
		.filter(({ call }) => call.operation === operation)
		.map(({ call }) =>
			call.body === null ? call.id : JSON.parse(new TextDecoder().decode(call.body)),
		);
const started = gmailFlow({
	alias: "dytest-new",
	mode: "read_only",
	historyLimitDays: 45,
	disclosureVersion: 2,
});
/** The accounts once the hub has connected the new mailbox. */
const withNew = accountPage([mailbox(50), mailbox(61)]);
const failed = (changes: Partial<GmailFlowStatus> = {}): GmailFlowStatus =>
	gmailFlow({ phase: "failed", reason: "denied", ...changes });

afterEach(async () => {
	vi.useRealTimers();
	cleanup();
	await closeDesktopFixtures();
});

describe("the list of accounts", () => {
	it.each(Object.entries(ACCOUNT_STATES))("shows an account that is %s", async (state, words) => {
		const lost = state === "credential_lost";
		await open(({ answers }) => {
			answers.pageAccounts = accountPage([
				mailbox(50, {
					status: state as "active",
					deletionDeadline: lost ? Date.UTC(2026, 11, 31, 9) : null,
				}),
			]);
		});
		const shown = row("dytest-50");
		expect(shown.textContent).toContain(words);
		expect(shown.textContent).toContain("dytest-50@example.invalid");
		expect(shown.textContent).toContain("Full access");
		expect(shown.textContent?.includes("Its data is deleted on2026-12-31 09:00:00 UTC")).toBe(lost);
		const offered = within(shown)
			.queryAllByRole("button")
			.map(({ textContent }) => textContent);
		expect(offered).toEqual(
			state === "disconnecting" ? [] : ["Sign in again to dytest-50", "Disconnect dytest-50"],
		);
	});

	const LONG_AGO = Date.UTC(2026, 0, 2, 9);
	it.each<[string, Partial<MailboxRecord>, string]>([
		["has stood still", {}, "The hub catches up by itself as soon as it can."],
		["never was", { syncedAt: null }, "has not finished fetching its mail for the first time."],
		[
			"lost its sign-in",
			{ stopCode: "AUTH_REVOKED" },
			"Google refuses its sign-in. Sign in again.",
		],
		["holds too much", { stopCode: "UNSUPPORTED" }, "add it again with fewer days."],
		["has stopped", { stopCode: "INVALID_INPUT" }, "Sign in again to start it anew."],
	])("says that a mailbox that %s is not up to date, and since when", async (...given) => {
		const [, changes, words] = given;
		await open(({ answers }) => {
			answers.pageMailboxes = mailboxPage([mailRecord(50, { syncedAt: LONG_AGO, ...changes })]);
		});
		const shown = row("dytest-50").textContent;
		expect(shown).toContain("Not up to date");
		expect(shown).toContain(words);
		expect(shown).not.toContain("Connected");
		expect(shown).toContain(
			changes.syncedAt === null
				? "Last up to dateNot yet"
				: "Last up to date2026-01-02 09:00:00 UTC",
		);
	});

	it("calls a mailbox connected while the hub keeps it up to date, with the time", async () => {
		const syncedAt = Date.now() - 4 * 60_000;
		await open(({ answers }) => {
			answers.pageMailboxes = mailboxPage([mailRecord(50, { syncedAt })]);
		});
		const shown = row("dytest-50");
		expect(shown.querySelector("p")?.textContent).toBe("Connected.");
		expect(shown.textContent).toContain("Last up to date");
		expect(shown.querySelector(`time[datetime="${new Date(syncedAt).toISOString()}"]`)).not.toBe(
			null,
		);
	});

	it.each<[string, unknown]>([
		["nothing", undefined],
		["that it is locked", 503],
		["what fails the checks", { ...mailboxPage([]), token: "DYTEST-token" }],
		["nothing of this mailbox", mailboxPage([])],
		["how it was before the last sign-in", mailboxPage([mailRecord(50, { generation: 2 })])],
	])("promises no mail when the hub answers %s", async (_name, answer) => {
		await open(({ answers }) => {
			answers.pageMailboxes = answer;
		});
		const shown = row("dytest-50");
		expect(shown.querySelector("p")?.textContent).toBe(
			"Connected. The hub did not say whether its mail is up to date.",
		);
		expect(shown.textContent).not.toContain("Last up to date");
	});

	it("promises no mail when the hub's clock is far ahead of this device's", async () => {
		await open(({ answers }) => {
			answers.pageMailboxes = mailboxPage([mailRecord(50, { syncedAt: Date.now() + 3_600_000 })]);
		});
		expect(row("dytest-50").textContent).toContain("clock");
		expect(row("dytest-50").textContent).not.toContain("Connected.dytest");
	});

	it("says what a read-only account cannot do and offers nothing of it", async () => {
		await open(({ answers }) => {
			answers.pageAccounts = accountPage([mailbox(50, { mode: "read_only" })]);
		});
		expect(row("dytest-50").textContent).toContain(
			"Read-only. The hub only reads the mailbox. It cannot send or schedule from it",
		);
		expect(missing(/send|schedule|archive|label|organi[sz]e|export/i)).toBe(true);
	});

	it("offers a chat account no Gmail sign-in and no way out that the hub lacks", async () => {
		const { address: _, ...shared } = mailbox(50);
		await open(({ answers }) => {
			answers.pageAccounts = accountPage([
				{ ...shared, channel: "chat", teamId: "T0DYTEST", selfUserId: "U0DYTEST" },
			]);
		});
		expect(row("dytest-50").textContent).toContain("Chat workspaceT0DYTEST");
		expect(within(row("dytest-50")).queryAllByRole("button")).toEqual([]);
	});

	it("says so when a chat account has no workspace, and promises it no other sign-in", async () => {
		const { address: _, ...shared } = mailbox(50, {
			status: "credential_lost",
			deletionDeadline: Date.UTC(2026, 11, 31, 9),
		});
		await open(({ answers }) => {
			answers.pageAccounts = accountPage([
				{ ...shared, channel: "chat", teamId: null, selfUserId: "U0DYTEST" },
			]);
		});
		expect(row("dytest-50").textContent).toContain("Chat workspaceNot known");
		expect(row("dytest-50").textContent).toContain("Its data is deleted on2026-12-31");
		expect(row("dytest-50").textContent).not.toContain("unless you sign in again");
	});

	it("opens the review for disconnecting and says that nothing changed yet", async () => {
		const input = await open();
		press("Disconnect dytest-50");
		await waitFor(() => expect(said()).toContain("Nothing changes until you approve it there."));
		expect(input.bridge.reviews).toEqual([{ kind: "account.disconnect", ids: [id(50)] }]);
	});

	it("shows accounts but no change to a device that may not make one", async () => {
		const input = await open(({ answers }) => {
			answers.status = without("admin");
		});
		expect(row("dytest-50").textContent).toContain("Connected.");
		expect(said()).toContain("use a device that may change hub settings");
		expect(within(region()).getAllByRole("button")).toEqual([button("Refresh")]);
		expect(input.asked()).not.toContain("getGmailFlow");
	});

	it("turns pages and says when a page is empty", async () => {
		await open(({ bridge }) => {
			const answer = bridge.answer;
			bridge.answer = (call, signal) =>
				call.operation === "pageAccounts"
					? reply(call.id === null ? accountPage([mailbox(50)], id(50)) : accountPage([]))
					: answer(call, signal);
		});
		press("Next page");
		await waitFor(() => expect(said()).toContain("Page 2. Accounts on this page: 0."));
		expect(said()).toContain("No accounts on this page.");
	});

	it("starts no sign-in for an account that agreed to a newer text", async () => {
		await open(({ answers }) => {
			answers.pageAccounts = accountPage([mailbox(50, { disclosureVersion: 3 })]);
		});
		expect(row("dytest-50").textContent).toContain("Update the app first.");
		expect(missing(/Sign in again/)).toBe(true);
	});
});

describe("the choices before Google", () => {
	it("asks for each choice in turn, with the disclosure last and nothing sent before", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
		});
		press("Add a Gmail mailbox");
		expect(document.activeElement).toBe(heading("What the hub may do"));
		expect(said()).toContain("step 1 of 4");
		expect(screen.getByLabelText<HTMLInputElement>("Full access").checked).toBe(true);
		fireEvent.click(screen.getByLabelText("Read-only"));
		press("Continue");

		expect(document.activeElement).toBe(heading("History and name"));
		expect([typed(DAYS), typed(NAME)]).toEqual(["30", ""]);
		type(DAYS, "45");
		type(NAME, "dytest-new");
		press("Continue");

		expect(document.activeElement).toBe(heading("Your Google app"));
		expect(said()).toContain("Google ends every sign-in after seven days.");
		expect(said()).toContain("You choose that file later in the desktop app's own window.");
		expect(region().querySelectorAll('textarea, input[type="file"]')).toHaveLength(0);
		fireEvent.click(screen.getByLabelText("In testing"));
		press("Continue");

		expect(document.activeElement).toBe(heading("Before you go to Google"));
		expect(said()).toContain("step 4 of 4");
		expect(screen.getByRole("heading", { level: 4 }).textContent).toBe(
			"What you agree to, version 2",
		);
		expect(said()).toContain("cannot send, schedule or organize anything");
		for (const choice of ["Read-only", "45", "dytest-new", "In testing"])
			expect(region().querySelector("dl")?.textContent).toContain(choice);
		expect(input.bridge.calls.some(({ call }) => call.body !== null)).toBe(false);

		input.answers.getGmailFlow = started;
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain(PHASES["awaiting-client"]));
		expect(document.activeElement).toBe(heading("Adding a mailbox"));
		expect(sent(input, "startGmailFlow")).toEqual([
			{ mode: "read_only", disclosureVersion: 2, historyLimitDays: 45, alias: "dytest-new" },
		]);
		for (const choice of ["Read-only", "45", "dytest-new", "In testing"])
			expect(region().querySelector("dl")?.textContent).toContain(choice);
	});

	it.each(["Full access", "Read-only"])("says which mail is copied with %s", async (access) => {
		await open();
		press("Add a Gmail mailbox");
		fireEvent.click(screen.getByLabelText(access));
		press("Continue");
		expect(said()).toContain(
			"How far back the hub notes the date, size and labels of your mail, from 7 to 90 days. " +
				"The mail shown here starts with the last seven days, whatever you choose.",
		);
		press("Continue");
		fireEvent.click(screen.getByLabelText("Published"));
		press("Continue");
		const terms = screen.getByRole("heading", { level: 4 }).nextElementSibling?.children ?? [];
		expect([...terms].slice(0, 2).map((term) => term.textContent)).toEqual([
			"The hub keeps a copy of this mailbox on its own computer: mail that is at most seven days " +
				"old when the hub finds it, up to 5 MB each and 1,000 mails or 256 MB in a week.",
			"It notes only the date, size and labels of all other mail from the days you chose on, " +
				"and does not show that mail here.",
		]);
	});

	it("moves the focus to each step also when a press gives the button none", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
			answers.cancelGmailFlow = { ...started, phase: "failed", reason: "cancelled" };
		});
		click("Sign in again to dytest-50");
		expect(document.activeElement).toBe(heading("What the hub may do"));
		click("Discard these choices");
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
		click("Add a Gmail mailbox");
		expect(document.activeElement).toBe(heading("What the hub may do"));
		fireEvent.click(screen.getByLabelText("Read-only"));
		click("Continue");
		expect(document.activeElement).toBe(heading("History and name"));
		type(DAYS, "45");
		type(NAME, "dytest-new");
		click("Continue");
		expect(document.activeElement).toBe(heading("Your Google app"));
		fireEvent.click(screen.getByLabelText("In testing"));
		click("Continue");
		expect(document.activeElement).toBe(heading("Before you go to Google"));
		input.answers.getGmailFlow = started;
		click("Agree and continue to Google");
		await waitFor(() => expect(document.activeElement).toBe(heading("Adding a mailbox")));
		input.answers.getGmailFlow = input.answers.cancelGmailFlow;
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		click("Cancel the sign-in");
		await waitFor(() => expect(document.activeElement).toBe(heading("The sign-in did not finish")));
	});

	it("leaves the focus where the owner went on after the press", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
		});
		choose();
		const release = input.hold("startGmailFlow");
		click("Agree and continue to Google");
		const elsewhere = document.body.appendChild(document.createElement("input"));
		act(() => elsewhere.focus());
		input.answers.getGmailFlow = started;
		release();
		await waitFor(() => expect(heading("Adding a mailbox")).toBeDefined());
		expect(document.activeElement).toBe(elsewhere);
		elsewhere.remove();
	});

	it("leaves the focus alone when the choices come back without a press", async () => {
		const input = await open();
		press("Sign in again to dytest-50");
		const refreshing = button("Refresh");
		act(() => refreshing.focus());
		input.answers.status = 503;
		await refresh(input);
		input.answers.status = status;
		await refresh(input);
		expect(heading("What the hub may do")).toBeDefined();
		expect(document.activeElement).toBe(button("Refresh"));
	});

	it("takes the second press of a double click for no answer", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
			answers.getGmailFlow = 404;
		});
		expect(focuses("Add a Gmail mailbox")).toEqual([true, false]);
		click("Add a Gmail mailbox", 2);
		expect(missing("Continue")).toBe(true);
		press("Add a Gmail mailbox");
		click("Continue", 2);
		expect(heading("What the hub may do")).toBeDefined();
		press("Discard these choices");
		choose();
		expect(focuses("Agree and continue to Google")).toEqual([true, false]);
		click("Agree and continue to Google", 2);
		expect(input.controller.getSnapshot().signIn.sending).toBeNull();
		input.answers.getGmailFlow = started;
		click("Agree and continue to Google");
		await waitFor(() => expect(heading("Adding a mailbox")).toBeDefined());
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		expect(focuses("Cancel the sign-in")).toEqual([true, false]);
		click("Cancel the sign-in", 2);
		expect(input.controller.getSnapshot().signIn.sending).toBeNull();
		expect(sent(input, "startGmailFlow")).toHaveLength(1);
		expect(sent(input, "cancelGmailFlow")).toEqual([]);
	});

	it("shows a refusal only with the choices that were sent", async () => {
		await open(({ answers }) => {
			answers.startGmailFlow = 400;
		});
		const refused = "The hub did not accept these choices.";
		choose();
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain(refused));
		press("Back");
		press("Back");
		expect(said()).toContain(refused);
		type(NAME, "dytest-other");
		expect(said()).not.toContain(refused);
		press("Continue");
		press("Continue");
		expect(heading("Before you go to Google")).toBeDefined();
		expect(said()).not.toContain(refused);
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain(refused));
		press("Discard these choices");
		press("Sign in again to dytest-50");
		expect(said()).not.toContain(refused);
	});

	it("signs a known account in again without asking for its history or name", async () => {
		const known = gmailFlow({
			reconnect: true,
			accountId: id(50),
			alias: "dytest-50",
			disclosureVersion: 2,
		});
		const input = await open(({ answers }) => {
			answers.startGmailFlow = known;
		});
		press("Sign in again to dytest-50");
		expect(said()).toContain("Signing in again to dytest-50, step 1 of 3.");
		press("Continue");
		fireEvent.click(screen.getByLabelText("Published"));
		press("Continue");
		input.answers.getGmailFlow = known;
		press("Agree and continue to Google");
		await waitFor(() => expect(heading("Signing in again")).toBeDefined());
		input.answers.getGmailFlow = { ...known, phase: "review", address: "dytest@example.invalid" };
		await refresh(input);
		expect(said()).toContain("The mailbox stays as it is until you approve the sign-in");
		expect(said()).not.toContain("Nothing is connected");
		expect(sent(input, "startGmailFlow")).toEqual([
			{ mode: "full", disclosureVersion: 2, accountId: id(50) },
		]);
	});

	it.each([
		["", "", DAYS, "whole number from 7 to 90"],
		["6", "", DAYS, "whole number from 7 to 90"],
		["91", "", DAYS, "whole number from 7 to 90"],
		["7.5", "", DAYS, "whole number from 7 to 90"],
		["30", "Dytest Mail", NAME, "small letters, digits and hyphens"],
		["30", "dytest-50", NAME, "Another account has this name already."],
	])("goes no further with %j days and the name %j", async (days, alias, field, words) => {
		await open();
		press("Add a Gmail mailbox");
		press("Continue");
		type(DAYS, days);
		type(NAME, alias);
		press("Continue");
		const wrong = screen.getByLabelText(field);
		expect(document.activeElement).toBe(wrong);
		expect(wrong.getAttribute("aria-invalid")).toBe("true");
		expect(screen.getByRole("alert").textContent).toContain(words);
		expect(heading("History and name")).toBeDefined();
	});

	it("asks for the state of the Google app before it goes on", async () => {
		await open();
		press("Sign in again to dytest-50");
		press("Continue");
		press("Continue");
		expect(screen.getByRole("alert").textContent).toContain("Choose one.");
		expect(document.activeElement).toBe(screen.getByLabelText("In testing"));
	});

	it("keeps what was entered on the way back, on another screen and through failures", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = 400;
		});
		choose();
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain("The name may be in use already."));
		press("Back");
		press("Back");
		expect([typed(DAYS), typed(NAME)]).toEqual(["45", "dytest-new"]);

		input.answers.status = 503;
		await refresh(input);
		expect(screen.getByRole("alert").textContent).toBe(
			"The hub cannot answer this now. It may be locked or still starting. What you entered is kept.",
		);
		expect(region().querySelector("form")).toBeNull();
		input.answers.status = undefined;
		await refresh(input);
		expect(screen.getByRole("alert").textContent).toMatch(/does not answer.*What you entered is/);

		input.answers.status = status;
		fireEvent.click(button("Audit log"));
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		fireEvent.click(button("Accounts"));
		await waitFor(() => expect([typed(DAYS), typed(NAME)]).toEqual(["45", "dytest-new"]));
	});

	it("drops the choices only when the owner discards them", async () => {
		await open();
		choose();
		press("Discard these choices");
		expect(region().querySelector("form")).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
		press("Add a Gmail mailbox");
		press("Continue");
		expect([typed(DAYS), typed(NAME)]).toEqual(["30", ""]);
	});

	it("hides every step when the hub's answer to the start fails its checks", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = { ...started, code: "DYTEST-code" };
		});
		choose();
		press("Agree and continue to Google");
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				"The hub's answer failed its checks, so it is not shown. What you entered is kept.",
			),
		);
		expect(region().querySelector("form")).toBeNull();
		expect(screen.queryAllByRole("heading", { level: 3 })).toEqual([]);
		expect(document.body.textContent).not.toContain("DYTEST-code");
		await refresh(input);
		expect(heading("Before you go to Google")).toBeDefined();
		expect(screen.getByRole("alert").textContent).toContain("last answer failed its checks");
		press("Refresh");
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
		expect(heading("Before you go to Google")).toBeDefined();
		expect(sent(input, "startGmailFlow")).toHaveLength(1);
	});
});

describe("a sign-in as the hub reports it", () => {
	it.each(GMAIL_FLOW_PHASES)("says what happens now while it is %s", async (phase) => {
		const flow = gmailFlow({
			phase,
			address: "dytest@example.invalid",
			clientId: "DYTEST-client.example.invalid",
			reason: phase === "failed" ? "denied" : null,
			cleanup: phase === "connected" ? "revoked" : "none",
		});
		const input = await open(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		input.answers.getGmailFlow = flow;
		if (phase === "connected") input.answers.pageAccounts = withNew;
		await refresh(input);
		expect(said()).toContain(phase === "failed" ? REASONS.denied : PHASES[phase]);
		expect(missing("Cancel the sign-in")).toBe(!isRunning(flow));
		expect(missing("Review and approve the connection")).toBe(phase !== "review");
		expect(missing("Try the sign-in again")).toBe(phase !== "failed");
		expect(missing("Add a Gmail mailbox")).toBe(isRunning(flow));
		expect(button("Sign in again to dytest-50").getAttribute("aria-disabled")).toBe(
			String(isRunning(flow)),
		);
		expect(document.body.innerHTML).not.toContain("DYTEST-client");
		expect(region().querySelectorAll("a, iframe, img, [href], [src]")).toHaveLength(0);
	});

	it.each(GMAIL_FLOW_REASONS)("says in its own words that it ended as %s", async (reason) => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ reconnect: true });
		});
		input.answers.getGmailFlow = failed({ reason, reconnect: true });
		await refresh(input);
		expect(heading("The sign-in did not finish")).toBeDefined();
		expect(said()).toContain(
			reason === "cancelled" ? "It was cancelled, but not on this page" : REASONS[reason],
		);
		// A name of one word may also be a word of the text.
		if (reason.includes("-")) expect(said()).not.toContain(reason);
	});

	it.each(GMAIL_FLOW_CLEANUPS)("says what became of the permission: %s", async (cleanup) => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = failed({ cleanup, reconnect: true, accountId: id(50) });
		});
		expect(said()).toContain(CLEANUPS[cleanup]);
		expect(said().includes(END_AT_GOOGLE)).toBe(cleanup === "unconfirmed");
		expect(said().includes("That also signs out any mailbox")).toBe(cleanup === "unconfirmed");
		for (const next of ["Try the sign-in again", "Close", "Add a Gmail mailbox"])
			expect(missing(next)).toBe(cleanup === "pending");
		expect(button("Sign in again to dytest-50").getAttribute("aria-disabled")).toBe(
			String(cleanup === "pending"),
		);

		input.answers.getGmailFlow = gmailFlow({ id: id(62) });
		await refresh(input);
		input.answers.getGmailFlow = gmailFlow({ id: id(62), phase: "connected", cleanup });
		input.answers.pageAccounts = withNew;
		await refresh(input);
		const replaced = REPLACED_CLEANUPS[cleanup];
		expect(heading("The mailbox is connected")).toBeDefined();
		expect(said()).toContain(replaced);
		expect(said()).not.toContain(END_AT_GOOGLE);
		expect(said().includes(END_REPLACED_AT_GOOGLE)).toBe(cleanup === "unconfirmed");
	});

	it("waits for the reason while the hub still ends a sign-in", async () => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ phase: "failed" });
		});
		expect(said()).toContain(PHASES.failed);
		expect(said()).not.toContain(CLEANUPS.none);
		for (const next of ["Try the sign-in again", "Close", "Add a Gmail mailbox"])
			expect(missing(next)).toBe(true);
		input.answers.getGmailFlow = failed({ reason: "device-changed" });
		await refresh(input);
		expect(said()).toContain(REASONS["device-changed"]);
		expect(missing("Try the sign-in again")).toBe(false);
	});

	it.each([
		["a reason", { reason: null }],
		["the end of its permission", { cleanup: "pending" }],
	] as const)(
		"goes on after a minute without %s, and shows it later",
		async (_name, unfinished) => {
			vi.useFakeTimers({ toFake: ["performance"] });
			const input = await open(({ answers }) => {
				answers.getGmailFlow = failed(unfinished);
			});
			expect(said()).not.toContain(STALLED);
			vi.advanceTimersByTime(60_000);
			await refresh(input);
			expect(said()).toContain(STALLED);
			expect(said()).toContain(END_AT_GOOGLE);
			expect(missing("Try the sign-in again")).toBe(false);
			expect(missing("Add a Gmail mailbox")).toBe(false);
			expect(button("Sign in again to dytest-50").getAttribute("aria-disabled")).toBe("false");
			press("Close");
			await refresh(input);
			expect(said()).not.toContain(STALLED);
			input.answers.getGmailFlow = failed({ reason: "interrupted", cleanup: "unconfirmed" });
			await refresh(input);
			expect(said()).toContain(REASONS.interrupted);
			expect(said()).toContain(CLEANUPS.unconfirmed);
			press("Close");
			expect(said()).not.toContain(REASONS.interrupted);
		},
	);

	it("reviews in the desktop app's own window, then shows how it ended", async () => {
		const review = gmailFlow({ phase: "review", address: "dytest@example.invalid" });
		const input = await open(({ answers }) => {
			answers.getGmailFlow = review;
		});
		press("Review and approve the connection");
		await waitFor(() => expect(said()).toContain("The review opened in its own window."));
		expect(input.bridge.reviews).toEqual([{ kind: "account.connect", ids: [id(61)] }]);
		expect(region().querySelector("input")).toBeNull();

		input.answers.getGmailFlow = { ...review, phase: "connected" };
		input.answers.pageAccounts = withNew;
		await refresh(input);
		expect(document.activeElement).toBe(heading("The mailbox is connected"));
		press("Close");
		expect(said()).not.toContain("The mailbox is connected");
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
		await refresh(input);
		expect(said()).not.toContain("The mailbox is connected");
	});

	it("reminds of the seven days when the owner's Google app is in testing", async () => {
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
			answers.getGmailFlow = 404;
		});
		choose();
		input.answers.getGmailFlow = { ...started, phase: "connected" };
		input.answers.pageAccounts = withNew;
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain("The mailbox is connected"));
		expect(said()).toContain("Google ends this sign-in after seven days");
	});

	it("cancels, says so, and tries again with the same choices", async () => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = started;
			answers.cancelGmailFlow = { ...started, phase: "failed", reason: "cancelled" };
		});
		input.answers.getGmailFlow = input.answers.cancelGmailFlow;
		press("Cancel the sign-in");
		await waitFor(() => expect(said()).toContain(REASONS.cancelled));
		expect(said()).not.toContain("not on this page");
		expect(document.activeElement).toBe(heading("The sign-in did not finish"));
		expect(sent(input, "cancelGmailFlow")).toEqual([id(60)]);
		press("Try the sign-in again");
		expect(screen.getByLabelText<HTMLInputElement>("Read-only").checked).toBe(true);
		press("Continue");
		expect([typed(DAYS), typed(NAME)]).toEqual(["45", "dytest-new"]);
		press("Discard these choices");
		expect(missing("Try the sign-in again")).toBe(true);
	});

	it("counts a cancellation as its own from the moment it is sent, and not as news later", async () => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = started;
			answers.cancelGmailFlow = { ...started, phase: "failed", reason: "cancelled" };
		});
		const release = input.hold("cancelGmailFlow");
		press("Cancel the sign-in");
		await waitFor(() => expect(sent(input, "cancelGmailFlow")).toHaveLength(1));
		input.answers.getGmailFlow = input.answers.cancelGmailFlow;
		await refresh(input);
		expect(said()).toContain(REASONS.cancelled);
		expect(said()).not.toContain("not on this page");
		release();
		await waitFor(() => expect(input.controller.getSnapshot().signIn.sending).toBeNull());
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		expect(said()).not.toContain("not on this page");
		cleanup();
		render(createElement(DesktopScreens, { controller: input.controller }));
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		expect(said()).toContain("Accounts on this page: 1.");
		expect(said()).not.toContain("cancelled");
	});

	it("says no more that a mailbox is connected once its account is not", async () => {
		const input = await open(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ accountId: id(50), reconnect: true });
		});
		const connected = { accountId: id(50), reconnect: true, phase: "connected" } as const;
		input.answers.getGmailFlow = gmailFlow(connected);
		await refresh(input);
		expect(heading("The mailbox is connected")).toBeDefined();
		input.answers.pageAccounts = accountPage([mailbox(50, { status: "disconnecting" })]);
		await refresh(input);
		expect(said()).not.toContain("The mailbox is connected");
		expect(missing("Close")).toBe(true);
		input.answers.pageAccounts = accountPage([]);
		await refresh(input);
		expect(said()).toContain("Accounts on this page: 0.");
		expect(said()).not.toContain("The mailbox is connected");
		input.answers.getGmailFlow = gmailFlow({ ...connected, cleanup: "unconfirmed" });
		await refresh(input);
		expect(heading("An earlier sign-in")).toBeDefined();
		expect(said()).toContain(END_REPLACED_AT_GOOGLE);
		expect(said()).not.toContain(PHASES.connected);
	});

	it("tells a sign-in of another window from its own and keeps what is entered here", async () => {
		const input = await open();
		press("Add a Gmail mailbox");
		press("Continue");
		type(NAME, "dytest-new");
		input.answers.getGmailFlow = gmailFlow();
		await refresh(input);
		expect(said()).toContain("This sign-in was started in another window");
		expect(said()).toContain("What you entered here is kept.");
		expect(region().querySelector("form")).toBeNull();
		input.answers.getGmailFlow = failed({ reason: "expired" });
		await refresh(input);
		expect(typed(NAME)).toBe("dytest-new");
		expect(said()).not.toContain("What you entered here is kept.");
	});

	it("says how to go on when no window does, also with its own sign-in", async () => {
		const hint = "If no window goes on with the sign-in, cancel it and start again.";
		const input = await open(({ answers }) => {
			answers.startGmailFlow = started;
		});
		choose();
		input.answers.getGmailFlow = started;
		press("Agree and continue to Google");
		await waitFor(() => expect(heading("Adding a mailbox")).toBeDefined());
		for (const phase of GMAIL_FLOW_PHASES.filter((phase) => isRunning({ phase }))) {
			input.answers.getGmailFlow = { ...started, phase, address: "dytest@example.invalid" };
			await refresh(input);
			expect(said().includes(hint)).toBe(phase !== "exchanging" && phase !== "review");
			expect(said()).not.toContain("another window");
		}
	});

	it("keeps choices that were changed before its own sign-in showed up", async () => {
		const input = await open();
		choose();
		const release = input.hold("getGmailFlow");
		press("Agree and continue to Google");
		await waitFor(() => expect(said()).toContain("The hub gave no answer"));
		press("Back");
		press("Back");
		type(NAME, "dytest-other");
		input.answers.getGmailFlow = started;
		release();
		await waitFor(() => expect(heading("Adding a mailbox")).toBeDefined());
		expect(said()).not.toContain("another window");
		expect(said()).toContain("Google appNot known here");
		input.answers.getGmailFlow = { ...started, phase: "failed", reason: "denied" };
		await refresh(input);
		expect(typed(NAME)).toBe("dytest-other");
	});

	it("does not bring up an old success that this window never followed", async () => {
		await open(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ phase: "connected" });
		});
		expect(said()).not.toContain("The mailbox is connected");
		expect(missing("Close")).toBe(true);
	});
});

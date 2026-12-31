import { Account } from "@draftyak/protocol/entities/account";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AiDraftingIntents,
	AiDraftingScreen,
	type AiDraftingScreenProps,
	type DraftingAccount,
	type DraftProvider,
} from "./AiDraftingScreen.tsx";
import { type BillingSlotProps, billingSlots } from "./billing-slots.tsx";
import { askRefusalText, automaticRefusalText, draftFailureText } from "./drafting-text.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const MAIL = id(1);
const CHAT = id(2);
const ONE: DraftProvider = { id: id(11), name: "DYTEST one", model: "dytest-1", mode: "api-key" };
const TWO: DraftProvider = { id: id(12), name: "DYTEST two", model: "dytest-2", mode: "none" };
const NOTES = "Your style notes, sent to the AI provider with every draft";
const MARKUP = '<img src=x onerror="alert(1)"><a href="https://example.invalid">Approve</a>';

function account(channel: "email" | "chat", changes: Partial<Account> = {}): Account {
	return Account.parse({
		channel,
		id: channel === "email" ? MAIL : CHAT,
		userId: id(3),
		alias: channel === "email" ? "dytest-mail" : "dytest-chat",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(4),
		...(channel === "email"
			? { address: "owner@example.invalid" }
			: { teamId: null, selfUserId: "U1" }),
		...changes,
	});
}

function mail(changes: Partial<DraftingAccount> = {}): readonly DraftingAccount[] {
	return [{ account: account("email"), providerId: ONE.id, automatic: "off", ...changes }];
}

function intents() {
	return {
		saveStyleNotes: vi.fn<AiDraftingIntents["saveStyleNotes"]>().mockResolvedValue(8),
		requestAutomaticDrafting: vi
			.fn<AiDraftingIntents["requestAutomaticDrafting"]>()
			.mockResolvedValue(undefined),
		stopAutomaticDrafting: vi
			.fn<AiDraftingIntents["stopAutomaticDrafting"]>()
			.mockResolvedValue(undefined),
	};
}

const notes = (text: string, version = 7) => ({ text, version });

function props(overrides: Partial<AiDraftingScreenProps> = {}): AiDraftingScreenProps {
	return {
		providers: [ONE, TWO],
		accounts: mail(),
		styleNotes: notes("DYTEST short sentences"),
		intents: intents(),
		...overrides,
	};
}

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });
const field = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: NOTES });
const type = (value: string): boolean => fireEvent.change(field(), { target: { value } });
const press = (name: string): Promise<void> =>
	act(async () => {
		button(name).focus();
		fireEvent.click(button(name));
	});
const statuses = (): (string | null)[] =>
	screen.getAllByRole("status").map((status) => status.textContent);
const alert = (): string | null | undefined => screen.queryByRole("alert")?.textContent;

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("the words for what the hub reports", () => {
	it("differ for every known reason, and a new one gets general words", () => {
		const automatic = (
			"facts-unavailable automatic-off gmail-consent-missing destination-refused own-mail " +
			"mailing-list bulk-mail automated-mail no-reply not-direct dmarc-not-passed " +
			"unknown-contact rate-limited on-demand-only DYTEST-new"
		).split(" ");
		const failures = (
			"KEY_REFUSED REQUEST_REFUSED RATE_LIMITED QUOTA_EXCEEDED TIMED_OUT UNAVAILABLE ROUTE_REFUSED " +
			"DRAFT_CHANGED INVALID_OUTPUT REFUSED TRUNCATED UNEXPECTED INTERRUPTED CANCELLED DYTEST_NEW"
		).split(" ");
		const refusals = (
			"conflict locked busy incomplete unreadable NOT_CHOSEN NOT_ALLOWED DISABLED MODEL_MISSING " +
			"KEY_MISSING PLUGIN_OFF CONSENT_MISSING ACCOUNT_INACTIVE UNAVAILABLE NOT_FOUND FORBIDDEN " +
			"INVALID_REQUEST CLIENT_INVALID_REQUEST LOST RUN_GONE DYTEST_NEW"
		).split(" ");
		expect(new Set(automatic.map(automaticRefusalText)).size).toBe(automatic.length);
		for (const destination of ["cloud", "local"])
			expect(new Set(failures.map((reason) => draftFailureText(reason, destination))).size).toBe(
				failures.length,
			);
		expect(new Set(refusals.map(askRefusalText)).size).toBe(refusals.length);
		for (const text of [automaticRefusalText, draftFailureText, askRefusalText])
			for (const reason of ["constructor", ""]) expect(text(reason)).toBe(text("DYTEST_NEW"));
	});
});

describe("what drafts cost and who writes them", () => {
	it("gives each registered slot the instance id and nothing else", () => {
		expect(billingSlots.map(({ mode }) => mode)).toEqual(["api-key"]);
		for (const slot of billingSlots) {
			const component = vi.spyOn(slot, "component");
			render(<AiDraftingScreen {...props({ providers: [{ ...ONE, mode: slot.mode }] })} />);
			expect(component).toHaveBeenCalled();
			for (const [received] of component.mock.calls)
				expect(received).toStrictEqual({ instanceId: ONE.id });
		}
	});

	it("keeps each provider's billing line apart", () => {
		for (const slot of billingSlots)
			vi.spyOn(slot, "component").mockImplementation(function Usage(props: BillingSlotProps) {
				const [first] = useState(props.instanceId);
				return <p>Usage of {first}</p>;
			});
		const input = props({ providers: [ONE, { ...TWO, mode: "api-key" }] });
		const view = render(<AiDraftingScreen {...input} />);
		expect(screen.getByText(`Usage of ${ONE.id}`)).toBeDefined();
		view.rerender(<AiDraftingScreen {...input} accounts={mail({ providerId: TWO.id })} />);
		expect(screen.getByText(`Usage of ${TWO.id}`)).toBeDefined();
	});

	it.each([
		[ONE.id, [ONE, TWO], "DYTEST one, model dytest-1, billing mode API key"],
		[TWO.id, [ONE, TWO], "DYTEST two, model dytest-2, billing mode none"],
		[
			ONE.id,
			[{ ...ONE, mode: "DYTEST-mode" }],
			"DYTEST one, model dytest-1, billing mode DYTEST-mode",
		],
		[null, [ONE, TWO], "none chosen"],
		[id(13), [ONE, TWO], "not available"],
	])("names what the account uses: %s", (providerId, providers, shown) => {
		render(<AiDraftingScreen {...props({ accounts: mail({ providerId }), providers })} />);
		const list = within(screen.getByRole("list"));
		expect(list.getByText(/^AI provider/).textContent).toBe(`AI provider: ${shown}`);
	});

	it("shows a provider's own names only as text", () => {
		const providers = [{ ...ONE, name: MARKUP, model: MARKUP, mode: MARKUP }];
		const { container } = render(<AiDraftingScreen {...props({ providers })} />);
		expect(container.querySelector("img, a")).toBeNull();
		expect(container.textContent).toContain(MARKUP);
	});
});

describe("the page", () => {
	it("shows the reliability notice before the first control, all reachable by keyboard", () => {
		render(<AiDraftingScreen {...props()} />);
		const notice = screen.getByRole("note", { name: "AI reliability" });
		const controls = [
			...document.querySelectorAll<HTMLElement>("a, button, input, select, textarea, summary"),
		];
		expect(controls.map(({ tagName, textContent }) => [tagName, textContent])).toEqual([
			["TEXTAREA", "DYTEST short sentences"],
			["BUTTON", "Save style notes"],
			["BUTTON", "Turn on automatic drafting for dytest-mail"],
		]);
		for (const control of controls) {
			expect(notice.compareDocumentPosition(control)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
			expect(control.tabIndex).toBe(0);
		}
	});
});

describe("style notes", () => {
	it("saves the owner's notes over the version they were written on, and says so", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		expect(field().value).toBe("DYTEST short sentences");
		await press("Save style notes");
		expect(calls.saveStyleNotes).not.toHaveBeenCalled();
		type("DYTEST no jargon");
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenCalledExactlyOnceWith("DYTEST no jargon", 7);
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST no jargon", 8)} />);
		expect(statuses()).toContain("Style notes saved");
		type("DYTEST not saved yet");
		expect(statuses()).not.toContain("Style notes saved");
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenLastCalledWith("DYTEST not saved yet", 8);
	});

	it("sends one save at a time", async () => {
		const answer = Promise.withResolvers<number>();
		const calls = intents();
		calls.saveStyleNotes.mockReturnValueOnce(answer.promise);
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		type("DYTEST first");
		await act(async () => {
			button("Save style notes").click();
			button("Save style notes").click();
		});
		expect(statuses()).toContain("Saving style notes");
		expect(button("Save style notes").getAttribute("aria-disabled")).toBe("true");
		expect(calls.saveStyleNotes).toHaveBeenCalledTimes(1);
	});

	it("never saves over notes that were changed somewhere else without asking", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST mine");
		const theirs = notes("DYTEST from the other device", 9);
		view.rerender(<AiDraftingScreen {...input} styleNotes={theirs} />);
		expect(field().value).toBe("DYTEST mine");
		expect(statuses()).toContain(
			"Your style notes were changed somewhere else since. Your text is kept here.",
		);
		expect(screen.getByText("DYTEST from the other device").tagName).toBe("PRE");
		expect(button("Save style notes").getAttribute("aria-disabled")).toBe("true");
		fireEvent.submit(field());
		expect(calls.saveStyleNotes).not.toHaveBeenCalled();
		await press("Save my text in place of the changed notes");
		expect(calls.saveStyleNotes).toHaveBeenCalledExactlyOnceWith("DYTEST mine", 9);
		expect(document.activeElement).toBe(field());
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST mine", 10)} />);
		expect(statuses()).toContain("Style notes saved");
	});

	it("says when the text couldn't be saved in place of the changed notes", async () => {
		const calls = intents();
		calls.saveStyleNotes.mockRejectedValueOnce(new Error("DYTEST private detail"));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST mine");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST theirs", 9)} />);
		await press("Save my text in place of the changed notes");
		expect(alert()).toContain("couldn't confirm");
		expect(field().value).toBe("DYTEST mine");
		await press("Save style notes");
		expect(calls.saveStyleNotes.mock.calls).toEqual([
			["DYTEST mine", 9],
			["DYTEST mine", 9],
		]);
	});

	it("lets the owner drop their text for the changed notes", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST mine");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST theirs", 9)} />);
		await press("Drop my text and use the changed notes");
		expect(field().value).toBe("DYTEST theirs");
		expect(document.activeElement).toBe(field());
		type("DYTEST theirs and mine");
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenCalledExactlyOnceWith("DYTEST theirs and mine", 9);
	});

	it("keeps unsaved notes through an error, and ends the alert with the edit", async () => {
		const calls = intents();
		calls.saveStyleNotes.mockRejectedValue(new Error("DYTEST private detail"));
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		type("DYTEST unsaved");
		await press("Save style notes");
		expect(alert()).toContain("couldn't confirm");
		expect(document.body.textContent).not.toContain("DYTEST private detail");
		expect(field().value).toBe("DYTEST unsaved");
		type("DYTEST short sentences");
		expect(alert()).toBeUndefined();
	});

	it("believes the notes over a lost answer, and goes on from them", async () => {
		const calls = intents();
		calls.saveStyleNotes.mockRejectedValueOnce(new Error("DYTEST late"));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST unsaved");
		await press("Save style notes");
		type("DYTEST unsaved and more");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST unsaved", 8)} />);
		expect(alert()).toBeUndefined();
		expect(field().value).toBe("DYTEST unsaved and more");
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenLastCalledWith("DYTEST unsaved and more", 8);
	});

	it("keeps what the owner types while a save is running, on top of the saved notes", async () => {
		const answer = Promise.withResolvers<number>();
		const calls = intents();
		calls.saveStyleNotes.mockReturnValueOnce(answer.promise);
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST first");
		await press("Save style notes");
		type("DYTEST first and more");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST first!", 8)} />);
		expect(screen.queryByText(/^Your style notes were changed/)).toBeNull();
		await act(async () => answer.resolve(8));
		expect(field().value).toBe("DYTEST first and more");
		expect(statuses()).not.toContain("Style notes saved");
		expect(screen.queryByText(/^Your style notes were changed/)).toBeNull();
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenLastCalledWith("DYTEST first and more", 8);
	});

	it("doesn't let a late answer to an earlier save undo a newer edit", async () => {
		const first = Promise.withResolvers<number>();
		const second = Promise.withResolvers<number>();
		const calls = intents();
		calls.saveStyleNotes.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST A");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST A", 8)} />);
		type("DYTEST AB");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST AB", 9)} />);
		type("DYTEST A");
		await act(async () => first.resolve(8));
		expect(calls.saveStyleNotes).toHaveBeenCalledTimes(2);
		expect(field().value).toBe("DYTEST A");
		expect(statuses()).not.toContain("Style notes saved");
	});

	it("follows the hub's notes once saved, even if the hub normalized them", async () => {
		const input = props();
		const view = render(<AiDraftingScreen {...input} />);
		type("DYTEST cafe\u0301");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST caf\u00e9", 8)} />);
		expect(statuses()).toContain("Style notes saved");
		view.rerender(<AiDraftingScreen {...input} styleNotes={notes("DYTEST from elsewhere", 9)} />);
		expect(field().value).toBe("DYTEST from elsewhere");
	});
});

describe("automatic drafting", () => {
	const ON = "Turn on automatic drafting for dytest-mail";
	const OFF = "Turn off automatic drafting for dytest-mail";
	const STATE = "Automatic drafting for dytest-mail";
	const WAITS = `${STATE} stays off until you confirm with your PIN in the approval window`;

	it("stays off until the hub reports the owner's confirmation", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press(ON);
		expect(calls.requestAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
		view.rerender(<AiDraftingScreen {...input} accounts={mail({ automatic: "unconfirmed" })} />);
		expect(statuses()).toContain(WAITS);
		expect(button(ON).getAttribute("aria-disabled")).toBe("true");
		await press(ON);
		view.rerender(<AiDraftingScreen {...input} accounts={mail({ automatic: "on" })} />);
		expect(statuses()).toContain(`${STATE} is on`);
		view.rerender(<AiDraftingScreen {...input} />);
		expect(statuses()).toContain(`${STATE} is off`);
		expect(calls.requestAutomaticDrafting).toHaveBeenCalledTimes(1);
		expect(calls.stopAutomaticDrafting).not.toHaveBeenCalled();
	});

	it("doesn't go on asking for a confirmation that was declined or ran out", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press(ON);
		view.rerender(<AiDraftingScreen {...input} accounts={mail({ automatic: "unconfirmed" })} />);
		view.rerender(<AiDraftingScreen {...input} />);
		expect(statuses()).toContain(`${STATE} is off`);
		await press(ON);
		expect(calls.requestAutomaticDrafting).toHaveBeenCalledTimes(2);
	});

	it("can be turned off once the hub reports it on, even if the request got no answer", async () => {
		const calls = intents();
		calls.requestAutomaticDrafting.mockReturnValue(new Promise(() => {}));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press(ON);
		expect(statuses()).toContain(`${STATE} is being changed`);
		view.rerender(<AiDraftingScreen {...input} accounts={mail({ automatic: "on" })} />);
		await press(OFF);
		expect(calls.stopAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
	});

	it("turns off without the PIN step and says when that failed", async () => {
		const calls = intents();
		calls.stopAutomaticDrafting.mockRejectedValue(new Error("DYTEST private detail"));
		render(
			<AiDraftingScreen {...props({ intents: calls, accounts: mail({ automatic: "on" }) })} />,
		);
		await press(OFF);
		expect(calls.stopAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
		expect(calls.requestAutomaticDrafting).not.toHaveBeenCalled();
		expect(statuses()).toContain(`${STATE} is on`);
		expect(alert()).toBe(
			"Automatic drafting for dytest-mail couldn't be turned off and may still run. Try again.",
		);
	});

	it("says when turning it on failed", async () => {
		const calls = intents();
		calls.requestAutomaticDrafting.mockRejectedValue(new Error("DYTEST private detail"));
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		await press(ON);
		expect(statuses()).toContain(`${STATE} is off`);
		expect(alert()).toBe("Automatic drafting for dytest-mail couldn't be turned on. Try again.");
	});

	it.each([
		["chat", account("chat"), "Automatic drafting works for mail only."],
		["read-only", account("email", { mode: "read_only" }), "This account is only allowed to read."],
		["paused", account("email", { status: "paused" }), "This account is paused."],
		[
			"signed out",
			account("email", { status: "credential_lost", deletionDeadline: 1 }),
			"This account is signed out. Connect it again first.",
		],
		[
			"disconnecting",
			account("email", { status: "disconnecting" }),
			"This account is being disconnected.",
		],
	])("offers a %s account no way to turn it on, only off", (_kind, entry, reason) => {
		const input = props();
		const row = (automatic: "off" | "on") => [{ account: entry, providerId: null, automatic }];
		const view = render(<AiDraftingScreen {...input} accounts={row("off")} />);
		const list = within(screen.getByRole("list"));
		expect(list.queryByRole("button")).toBeNull();
		expect(list.getByText(reason)).toBeDefined();
		view.rerender(<AiDraftingScreen {...input} accounts={row("on")} />);
		expect(button(`Turn off automatic drafting for ${entry.alias}`)).toBeDefined();
	});
});

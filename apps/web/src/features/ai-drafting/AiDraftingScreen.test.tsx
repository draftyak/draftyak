import { Account } from "@draftyak/protocol/entities/account";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AiDraftingIntents,
	AiDraftingScreen,
	type AiDraftingScreenProps,
	type DraftAttempt,
	type DraftingThread,
	type DraftProvider,
} from "./AiDraftingScreen.tsx";
import { billingSlots } from "./billing-slots.tsx";
import { automaticRefusalText, draftFailureText } from "./drafting-text.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const MAIL = id(1);
const CHAT = id(2);
const ONE: DraftProvider = { id: id(11), name: "DYTEST one", model: "dytest-1", mode: "api-key" };
const TWO: DraftProvider = { id: id(12), name: "DYTEST two", model: "dytest-2", mode: "none" };
const INSTRUCTION = "What should the reply say? (optional)";
const NOTES = "Your style notes, sent to the AI provider with every draft";
const MARKUP =
	'<img src=x onerror="alert(1)"><a href="https://example.invalid">Approve</a><button>Send</button>';

function account(channel: "email" | "chat"): Account {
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
	});
}

function thread(overrides: Partial<DraftingThread> = {}, conversationId = id(21)): DraftingThread {
	return {
		conversation: Conversation.parse({
			channel: "email",
			id: conversationId,
			accountId: MAIL,
			workspaceId: null,
			assigneeUserId: null,
			archived: false,
			read: false,
			lastMessageAt: 0,
			threadId: "DYTEST-thread",
			subject: { untrusted: true, text: "DYTEST subject" },
			labelIds: [],
		}),
		lastAttempt: null,
		automaticRefusal: null,
		...overrides,
	};
}

function attempt(
	result: DraftAttempt["result"],
	overrides: Partial<DraftAttempt> = {},
): DraftAttempt {
	return { id: id(41), startedBy: "owner", provider: ONE, result, ...overrides };
}

function failed(
	reason: string,
	providerText: string | null = null,
	overrides: Partial<DraftAttempt> = {},
): DraftAttempt {
	return attempt({ status: "failed", reason, providerText }, overrides);
}

function intents() {
	return {
		requestDraft: vi.fn<AiDraftingIntents["requestDraft"]>().mockResolvedValue(undefined),
		openSuggestion: vi.fn<AiDraftingIntents["openSuggestion"]>(),
		saveStyleNotes: vi.fn<AiDraftingIntents["saveStyleNotes"]>().mockResolvedValue(undefined),
		requestAutomaticDrafting: vi
			.fn<AiDraftingIntents["requestAutomaticDrafting"]>()
			.mockResolvedValue(undefined),
		stopAutomaticDrafting: vi
			.fn<AiDraftingIntents["stopAutomaticDrafting"]>()
			.mockResolvedValue(undefined),
	};
}

function props(overrides: Partial<AiDraftingScreenProps> = {}): AiDraftingScreenProps {
	return {
		thread: thread(),
		providers: [ONE, TWO],
		accounts: [{ account: account("email"), providerId: ONE.id, automatic: false }],
		styleNotes: "DYTEST short sentences",
		intents: intents(),
		...overrides,
	};
}

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });
const field = (name: string): HTMLTextAreaElement => screen.getByRole("textbox", { name });
const radio = (provider: DraftProvider): HTMLInputElement =>
	screen.getByRole("radio", { name: new RegExp(`^${provider.name}, model ${provider.model}`) });
const type = (name: string, value: string): boolean =>
	fireEvent.change(field(name), { target: { value } });
const press = (name: string): Promise<void> =>
	act(async () => {
		fireEvent.click(button(name));
	});
const statuses = (): (string | null)[] =>
	screen.getAllByRole("status").map((status) => status.textContent);
const controls = (): HTMLElement[] => [
	...document.querySelectorAll<HTMLElement>("a, button, input, select, textarea, summary"),
];

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("asking for a draft", () => {
	it("asks with the provider, billing mode and text the owner chose", async () => {
		const calls = intents();
		const accounts = [
			{ account: account("chat"), providerId: TWO.id, automatic: false },
			{ account: account("email"), providerId: ONE.id, automatic: false },
		];
		render(<AiDraftingScreen {...props({ accounts, intents: calls })} />);
		expect(radio(ONE).checked).toBe(true);
		fireEvent.click(radio(TWO));
		type(INSTRUCTION, "DYTEST say yes");
		await press("Ask for a draft");
		expect(calls.requestDraft).toHaveBeenCalledExactlyOnceWith({
			conversationId: id(21),
			instanceId: TWO.id,
			mode: "none",
			instruction: "DYTEST say yes",
		});
	});

	it("waits for the owner's choice when the account has no provider yet", () => {
		const calls = intents();
		const accounts = [{ account: account("email"), providerId: null, automatic: false }];
		render(<AiDraftingScreen {...props({ accounts, intents: calls })} />);
		expect([radio(ONE).checked, radio(TWO).checked]).toEqual([false, false]);
		expect(radio(ONE).required).toBe(true);
		fireEvent.submit(field(INSTRUCTION));
		expect(calls.requestDraft).not.toHaveBeenCalled();
	});

	it("offers no request without a provider or a conversation it can read", () => {
		const input = props({ providers: [] });
		const view = render(<AiDraftingScreen {...input} />);
		expect(screen.getByText("Set up an AI provider before you ask for a draft.")).toBeDefined();
		expect(screen.queryByRole("button", { name: "Ask for a draft" })).toBeNull();
		view.rerender(<AiDraftingScreen {...input} thread={null} />);
		expect(screen.getByText("Choose a conversation first.")).toBeDefined();
		const broken = { ...thread(), conversation: {} as Conversation };
		view.rerender(<AiDraftingScreen {...input} thread={broken} />);
		expect(screen.getByRole("alert").textContent).toBe("Conversation unavailable");
	});

	it("sends one request at a time and keeps focus on its button", async () => {
		const answer = Promise.withResolvers<void>();
		const calls = intents();
		calls.requestDraft.mockReturnValue(answer.promise);
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		button("Ask for a draft").focus();
		await act(async () => {
			button("Ask for a draft").click();
			button("Ask for a draft").click();
		});
		expect(statuses()[0]).toBe("Sending your request");
		expect(button("Ask for a draft").getAttribute("aria-disabled")).toBe("true");
		expect(button("Ask for a draft").disabled).toBe(false);
		const running = thread({ lastAttempt: attempt({ status: "drafting" }) });
		view.rerender(<AiDraftingScreen {...input} thread={running} />);
		await act(async () => answer.resolve());
		await press("Ask for a draft");
		expect(statuses()[0]).toBe("Writing a draft");
		expect(calls.requestDraft).toHaveBeenCalledTimes(1);
		expect(document.activeElement).toBe(button("Ask for a draft"));
	});

	it("believes the hub's new attempt over a late answer to the request", async () => {
		const answer = Promise.withResolvers<void>();
		const calls = intents();
		calls.requestDraft.mockReturnValueOnce(answer.promise);
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press("Ask for a draft");
		const lastAttempt = attempt({ status: "ready", draftId: id(31) });
		view.rerender(<AiDraftingScreen {...input} thread={thread({ lastAttempt })} />);
		expect(statuses()[0]).toBe("A suggestion is ready for your review");
		await press("Ask for a draft");
		expect(calls.requestDraft).toHaveBeenCalledTimes(2);
		await act(async () => answer.reject(new Error("DYTEST late")));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("keeps the owner's text and provider after an error and tries nothing else", async () => {
		const calls = intents();
		calls.requestDraft.mockRejectedValue(new Error("DYTEST private detail"));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		fireEvent.click(radio(TWO));
		type(INSTRUCTION, "DYTEST keep me");
		await press("Ask for a draft");
		expect(document.body.textContent).not.toContain("DYTEST private detail");
		const automatic = attempt({ status: "drafting" }, { startedBy: "automatic" });
		view.rerender(<AiDraftingScreen {...input} thread={thread({ lastAttempt: automatic })} />);
		expect(screen.getByRole("alert").textContent).toContain("it didn't try another provider");
		const lastAttempt = failed("invalid", null, { id: id(42) });
		view.rerender(<AiDraftingScreen {...input} thread={thread({ lastAttempt })} />);
		expect(screen.getByRole("alert").textContent).toBe(draftFailureText("invalid"));
		expect(field(INSTRUCTION).value).toBe("DYTEST keep me");
		expect(radio(TWO).checked).toBe(true);
		expect(calls.requestDraft).toHaveBeenCalledTimes(1);
		await press("Ask for a draft");
		expect(calls.requestDraft.mock.calls[1]).toEqual(calls.requestDraft.mock.calls[0]);
	});

	it.each([
		["is gone", [ONE]],
		["bills another way", [ONE, { ...TWO, mode: "api-key" }]],
	])("asks the owner to choose again when the chosen provider %s", async (_change, providers) => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		fireEvent.click(radio(TWO));
		view.rerender(<AiDraftingScreen {...input} providers={providers} />);
		expect(screen.getByRole("alert").textContent).toContain("Choose again");
		expect(screen.getAllByRole<HTMLInputElement>("radio").some(({ checked }) => checked)).toBe(
			false,
		);
		fireEvent.submit(field(INSTRUCTION));
		expect(calls.requestDraft).not.toHaveBeenCalled();
	});

	it("doesn't carry the owner's text over to another conversation", () => {
		const input = props();
		const view = render(<AiDraftingScreen {...input} />);
		type(INSTRUCTION, "DYTEST only for the first");
		view.rerender(<AiDraftingScreen {...input} thread={thread({}, id(22))} />);
		expect(field(INSTRUCTION).value).toBe("");
	});

	it.each([
		["another conversation", thread({}, id(22))],
		["none", null],
		["one it can't read", { ...thread(), conversation: {} as Conversation }],
	])("asks the same way again after the owner looked at %s", async (_what, elsewhere) => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		fireEvent.click(radio(TWO));
		type(INSTRUCTION, "DYTEST keep me");
		await press("Ask for a draft");
		view.rerender(<AiDraftingScreen {...input} thread={elsewhere} />);
		const lastAttempt = failed("TRANSIENT", null, { provider: TWO });
		view.rerender(<AiDraftingScreen {...input} thread={thread({ lastAttempt })} />);
		expect(field(INSTRUCTION).value).toBe("DYTEST keep me");
		expect(radio(TWO).checked).toBe(true);
		await press("Ask for a draft");
		expect(calls.requestDraft).toHaveBeenCalledTimes(2);
		expect(calls.requestDraft.mock.calls[1]).toEqual(calls.requestDraft.mock.calls[0]);
	});

	it("keeps an open request and its answer with their own conversation", async () => {
		const answer = Promise.withResolvers<void>();
		const calls = intents();
		calls.requestDraft.mockReturnValueOnce(answer.promise);
		const input = props({ intents: calls });
		const other = thread({}, id(22));
		const view = render(<AiDraftingScreen {...input} />);
		await press("Ask for a draft");
		view.rerender(<AiDraftingScreen {...input} thread={other} />);
		expect(statuses()[0]).toBe("");
		await press("Ask for a draft");
		expect(calls.requestDraft.mock.calls.map(([{ conversationId }]) => conversationId)).toEqual([
			id(21),
			id(22),
		]);
		view.rerender(<AiDraftingScreen {...input} />);
		expect(statuses()[0]).toBe("Sending your request");
		await press("Ask for a draft");
		expect(calls.requestDraft).toHaveBeenCalledTimes(2);
		view.rerender(<AiDraftingScreen {...input} thread={other} />);
		await act(async () => answer.reject(new Error("DYTEST late")));
		expect(screen.queryByRole("alert")).toBeNull();
		view.rerender(<AiDraftingScreen {...input} />);
		expect(screen.getByRole("alert").textContent).toContain("before you ask again");
	});
});

describe("showing how a draft went", () => {
	it("names the provider and billing mode a failed draft used, not the current choice", () => {
		const calls = intents();
		const lastAttempt = failed("QUOTA_EXCEEDED", null, { startedBy: "automatic" });
		render(<AiDraftingScreen {...props({ intents: calls, thread: thread({ lastAttempt }) })} />);
		fireEvent.click(radio(TWO));
		expect(screen.getByText(/^Last draft/).textContent).toBe(
			"Last draft: started by automatic drafting, with DYTEST one, model dytest-1, billing mode API key.",
		);
		expect(screen.getByRole("alert").textContent).toBe(draftFailureText("QUOTA_EXCEEDED"));
		expect(calls.requestDraft).not.toHaveBeenCalled();
	});

	it("announces a second failure that reads like the first", () => {
		const input = props({ thread: thread({ lastAttempt: failed("TRANSIENT") }) });
		const view = render(<AiDraftingScreen {...input} />);
		const first = screen.getByRole("alert");
		const lastAttempt = failed("TRANSIENT", null, { id: id(42) });
		view.rerender(<AiDraftingScreen {...input} thread={thread({ lastAttempt })} />);
		expect(screen.getByRole("alert")).not.toBe(first);
	});

	it("shows provider text only as text, up to the contract's limit", () => {
		const long = `${MARKUP}${"x".repeat(2_000)}`;
		const provider = { ...ONE, name: MARKUP, model: MARKUP };
		const lastAttempt = failed("refusal", long, { provider });
		const { container } = render(
			<AiDraftingScreen {...props({ thread: thread({ lastAttempt }) })} />,
		);
		expect(container.querySelector("blockquote")?.textContent).toBe(long.slice(0, 2_000));
		expect(container.querySelector("img, a")).toBeNull();
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		expect(screen.getByRole("alert").textContent).toBe(draftFailureText("refusal"));
	});

	it.each(["DYTEST-new", "constructor", ""])(
		"covers the unknown reason %j in general words",
		(reason) => {
			const automaticRefusal = reason;
			const lastAttempt = failed(reason);
			render(
				<AiDraftingScreen {...props({ thread: thread({ automaticRefusal, lastAttempt }) })} />,
			);
			expect(screen.getByRole("alert").textContent).toBe(
				"The draft failed for a reason this screen doesn't know.",
			);
			expect(screen.getByText(/^Not drafted automatically/).textContent).toBe(
				"Not drafted automatically. This screen doesn't know the reason. You can still ask for a draft.",
			);
		},
	);

	it("gives every known reason its own words", () => {
		const refusals = (
			"facts-unavailable automatic-off gmail-consent-missing destination-refused own-mail " +
			"mailing-list bulk-mail automated-mail no-reply not-direct dmarc-not-passed " +
			"unknown-contact rate-limited on-demand-only DYTEST-new"
		).split(" ");
		const failures = (
			"refusal truncated invalid unexpected AUTH_REVOKED RATE_LIMITED QUOTA_EXCEEDED NOT_FOUND " +
			"PERMISSION_DENIED TRANSIENT INVALID_INPUT UNSUPPORTED PROVIDER_CALL_REFUSED " +
			"PROVIDER_POLICY_REFUSED DYTEST-new"
		).split(" ");
		expect(new Set(refusals.map(automaticRefusalText)).size).toBe(refusals.length);
		expect(new Set(failures.map(draftFailureText)).size).toBe(failures.length);
	});
});

describe("billing slots", () => {
	it("gives each registered slot the instance id and nothing else", () => {
		expect(billingSlots.map(({ mode }) => mode)).toEqual(["api-key"]);
		for (const slot of billingSlots) {
			const component = vi.spyOn(slot, "component");
			const providers = [{ ...ONE, mode: slot.mode }];
			render(<AiDraftingScreen {...props({ providers })} />);
			expect(component).toHaveBeenCalled();
			for (const [received] of component.mock.calls)
				expect(received).toStrictEqual({ instanceId: ONE.id });
		}
	});

	it("keeps a slot's own controls from asking for a draft", () => {
		const calls = intents();
		for (const slot of billingSlots)
			vi.spyOn(slot, "component").mockReturnValue(<input type="submit" value="DYTEST usage" />);
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		fireEvent.click(button("DYTEST usage"));
		expect(calls.requestDraft).not.toHaveBeenCalled();
	});

	it("still names a billing mode that has no slot", () => {
		render(<AiDraftingScreen {...props({ providers: [{ ...ONE, mode: "DYTEST-mode" }] })} />);
		expect(radio(ONE).labels?.[0]?.textContent).toContain("billing mode DYTEST-mode");
	});
});

describe("suggestions only", () => {
	it.each([
		["a ready suggestion", attempt({ status: "ready", draftId: id(31) }), ["Open the suggestion"]],
		["a failed draft", failed("TRANSIENT", MARKUP), []],
	])("offers no control that approves or sends beside %s", async (_state, lastAttempt, extra) => {
		const calls = intents();
		render(<AiDraftingScreen {...props({ intents: calls, thread: thread({ lastAttempt }) })} />);
		const names = screen.getAllByRole("button").map(({ textContent }) => textContent);
		expect(names).toEqual([
			"Ask for a draft",
			...extra,
			"Save style notes",
			"Turn on automatic drafting for dytest-mail",
		]);
		expect(controls()).toHaveLength(names.length + 4);
		if (extra.length === 0) return;
		await press("Open the suggestion");
		expect(calls.openSuggestion).toHaveBeenCalledExactlyOnceWith(id(31));
	});

	it("shows the reliability notice before the first control, all reachable by keyboard", () => {
		render(<AiDraftingScreen {...props()} />);
		const notice = screen.getByRole("note", { name: "AI reliability" });
		for (const control of controls()) {
			expect(notice.compareDocumentPosition(control)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
			expect(control.tabIndex).toBe(0);
		}
	});
});

describe("style notes", () => {
	it("saves the owner's notes and says so", async () => {
		const calls = intents();
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		expect(field(NOTES).value).toBe("DYTEST short sentences");
		await press("Save style notes");
		expect(calls.saveStyleNotes).not.toHaveBeenCalled();
		type(NOTES, "DYTEST no jargon");
		await press("Save style notes");
		expect(calls.saveStyleNotes).toHaveBeenCalledExactlyOnceWith("DYTEST no jargon");
		expect(statuses()).toContain("Style notes saved");
		type(NOTES, "DYTEST not saved yet");
		expect(statuses()).not.toContain("Style notes saved");
	});

	it("keeps unsaved notes through an error and a refresh", async () => {
		const calls = intents();
		calls.saveStyleNotes.mockRejectedValue(new Error("DYTEST private detail"));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type(NOTES, "DYTEST unsaved");
		await press("Save style notes");
		expect(screen.getByRole("alert").textContent).toContain("couldn't confirm");
		view.rerender(<AiDraftingScreen {...input} styleNotes="DYTEST from elsewhere" />);
		expect(field(NOTES).value).toBe("DYTEST unsaved");
		view.rerender(<AiDraftingScreen {...input} styleNotes="DYTEST unsaved" />);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(statuses()).toContain("Style notes saved");
	});

	it("keeps what the owner types while a save is running", async () => {
		const answer = Promise.withResolvers<void>();
		const calls = intents();
		calls.saveStyleNotes.mockReturnValueOnce(answer.promise);
		render(<AiDraftingScreen {...props({ intents: calls })} />);
		type(NOTES, "DYTEST first");
		await press("Save style notes");
		type(NOTES, "DYTEST first and more");
		await act(async () => answer.resolve());
		expect(field(NOTES).value).toBe("DYTEST first and more");
		expect(statuses()).not.toContain("Style notes saved");
	});

	it("doesn't let a late answer to an earlier save undo a newer edit", async () => {
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const calls = intents();
		calls.saveStyleNotes.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		type(NOTES, "DYTEST A");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes="DYTEST A" />);
		type(NOTES, "DYTEST AB");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes="DYTEST AB" />);
		type(NOTES, "DYTEST A");
		await act(async () => first.resolve());
		expect(calls.saveStyleNotes).toHaveBeenCalledTimes(2);
		expect(field(NOTES).value).toBe("DYTEST A");
		expect(statuses()).not.toContain("Style notes saved");
	});

	it("follows the hub's notes once saved, even if the hub normalized them", async () => {
		const input = props();
		const view = render(<AiDraftingScreen {...input} />);
		type(NOTES, "DYTEST cafe\u0301");
		await press("Save style notes");
		view.rerender(<AiDraftingScreen {...input} styleNotes={"DYTEST caf\u00e9"} />);
		expect(statuses()).toContain("Style notes saved");
		view.rerender(<AiDraftingScreen {...input} styleNotes="DYTEST from elsewhere" />);
		expect(field(NOTES).value).toBe("DYTEST from elsewhere");
		type(NOTES, "DYTEST cafe\u0301");
		expect(statuses()).not.toContain("Style notes saved");
	});
});

describe("automatic drafting", () => {
	const ON = "Turn on automatic drafting for dytest-mail";
	const OFF = "Turn off automatic drafting for dytest-mail";
	const STATE = "Automatic drafting for dytest-mail";
	const mail = (automatic: boolean) => [
		{ account: account("email"), providerId: ONE.id, automatic },
	];

	it("stays off until the hub reports the owner's confirmation", async () => {
		const calls = intents();
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press(ON);
		expect(calls.requestAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
		expect(statuses()).toContain(
			`${STATE} stays off until you confirm with your PIN in the approval window`,
		);
		view.rerender(<AiDraftingScreen {...input} accounts={mail(true)} />);
		expect(statuses()).toContain(`${STATE} is on`);
		view.rerender(<AiDraftingScreen {...input} accounts={mail(false)} />);
		expect(statuses()).toContain(`${STATE} is off`);
		expect(calls.stopAutomaticDrafting).not.toHaveBeenCalled();
	});

	it("can be turned off once the hub reports it on, even if the request got no answer", async () => {
		const calls = intents();
		calls.requestAutomaticDrafting.mockReturnValue(new Promise(() => {}));
		const input = props({ intents: calls });
		const view = render(<AiDraftingScreen {...input} />);
		await press(ON);
		expect(statuses()).toContain(`${STATE} is being changed`);
		view.rerender(<AiDraftingScreen {...input} accounts={mail(true)} />);
		await press(OFF);
		expect(calls.stopAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
	});

	it("turns off without the PIN step and says when that failed", async () => {
		const calls = intents();
		calls.stopAutomaticDrafting.mockRejectedValue(new Error("DYTEST private detail"));
		render(<AiDraftingScreen {...props({ intents: calls, accounts: mail(true) })} />);
		await press(OFF);
		expect(calls.stopAutomaticDrafting).toHaveBeenCalledExactlyOnceWith(MAIL);
		expect(calls.requestAutomaticDrafting).not.toHaveBeenCalled();
		expect(statuses()).toContain(`${STATE} is on`);
		expect(screen.getByRole("alert").textContent).toBe(
			"Automatic drafting for dytest-mail couldn't be turned off and may still run. Try again.",
		);
	});

	it("offers chat accounts no way to turn it on, only off", () => {
		const chat = (automatic: boolean) => [
			{ account: account("chat"), providerId: null, automatic },
		];
		const input = props({ thread: null });
		const view = render(<AiDraftingScreen {...input} accounts={chat(false)} />);
		const list = within(screen.getByRole("list"));
		expect(list.queryByRole("button")).toBeNull();
		expect(list.getByText("Automatic drafting works for mail only.")).toBeDefined();
		view.rerender(<AiDraftingScreen {...input} accounts={chat(true)} />);
		expect(button("Turn off automatic drafting for dytest-chat")).toBeDefined();
	});

	it.each([
		[ONE.id, "DYTEST one, model dytest-1, billing mode API key"],
		[null, "none chosen"],
		[id(13), "not available"],
	])("shows what automatic drafts use when the account's provider is %j", (providerId, shown) => {
		const accounts = [{ account: account("email"), providerId, automatic: true }];
		render(<AiDraftingScreen {...props({ accounts })} />);
		const list = within(screen.getByRole("list"));
		expect(list.getByText(/^AI provider/).textContent).toBe(`AI provider: ${shown}`);
	});
});

import { Account } from "@draftyak/protocol/entities/account";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVERYTHING } from "../../../test/ai-routing-fixture.ts";
import { displayTime } from "../../inbox/presentation.ts";
import { addAiMode } from "../ai-modes.ts";
import {
	type AiRoutingIntents,
	AiRoutingScreen,
	type AiRoutingScreenProps,
	type ProviderAnswer,
	type RoutingAbilities,
	type RoutingAccount,
	type RoutingAnswer,
	type RoutingPermission,
	type RoutingProvider,
} from "./AiRoutingScreen.tsx";
import { openAddProvider, PROVIDER_CHOICES } from "./add-provider.ts";
import { providerSlots } from "./provider-slots.tsx";

const id = (value: number): string => String(value).padStart(26, "0");
const LOCAL: RoutingProvider = {
	id: id(11),
	name: "DYTEST desk",
	hosted: false,
	mode: "none",
	endpoint: "http://127.0.0.1:8080/v1/chat/completions",
	destination: "local",
	model: "dytest-desk",
	training: "no-train",
	state: "enabled",
	revision: 1,
};
const CLOUD: RoutingProvider = {
	id: id(12),
	name: "DYTEST cloud",
	hosted: true,
	mode: "api-key",
	endpoint: "https://models.example.invalid/v1/messages",
	destination: "cloud-no-train",
	model: "dytest-cloud",
	training: "no-train",
	state: "enabled",
	revision: 1,
};
/** A server of the owner's own in the local network, with a key. */
const NETWORK: RoutingProvider = {
	...CLOUD,
	id: id(13),
	name: "DYTEST network",
	hosted: false,
	endpoint: "https://192.168.0.2/v1/chat/completions",
	destination: "local-network",
	revision: 7,
};
/** What the hub lists once "DYTEST new" was added. */
const ADDED: RoutingProvider = { ...CLOUD, id: id(15), name: "DYTEST new" };
const ALLOW = "Allow DYTEST cloud for dytest-mail";
const STOP = "Stop allowing DYTEST cloud for dytest-mail";
const CONTINUE = "Continue in the approval window";
const SINCE: RoutingPermission = { providerId: CLOUD.id, since: 0, lapsed: null };
const AGAIN =
	"The hub keeps that permission, and it counts again once the address leads back to where it did then.";
const TIME = displayTime(0);
const MAIL = "dytest-mail (Gmail, owner@example.invalid)";
const CHAT = "dytest-chat (Slack, workspace T0DYTEST)";
const MARKUP = '<img src=x onerror="alert(1)"><a href="https://example.invalid">Allowed</a>';

const routing = (
	permissions: readonly RoutingPermission[] = [],
	providerId: string | null = null,
): NonNullable<RoutingAccount["routing"]> => ({
	revision: 3,
	providerId,
	refusal: providerId === null ? "not-chosen" : null,
	automatic: false,
	permissions,
});

function account(channel: "email" | "chat", status = "active"): Account {
	return Account.parse({
		channel,
		id: channel === "email" ? id(1) : id(2),
		userId: id(3),
		alias: channel === "email" ? "dytest-mail" : "dytest-chat",
		mode: "full",
		status,
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(4),
		...(channel === "email"
			? { address: "owner@example.invalid" }
			: { teamId: "T0DYTEST", selfUserId: "U1" }),
	});
}

function intents() {
	return {
		requestPermission: vi.fn<AiRoutingIntents["requestPermission"]>().mockResolvedValue("done"),
		withdrawPermission: vi.fn<AiRoutingIntents["withdrawPermission"]>().mockResolvedValue("done"),
		chooseProvider: vi.fn<AiRoutingIntents["chooseProvider"]>().mockResolvedValue("done"),
		enterKey: vi.fn<AiRoutingIntents["enterKey"]>().mockResolvedValue("done"),
		addProvider: vi.fn<AiRoutingIntents["addProvider"]>().mockResolvedValue("done"),
		changeProvider: vi.fn<AiRoutingIntents["changeProvider"]>().mockResolvedValue("done"),
		removeProvider: vi.fn<AiRoutingIntents["removeProvider"]>().mockResolvedValue("done"),
		hideRemoved: vi.fn<AiRoutingIntents["hideRemoved"]>(),
	};
}

function props(overrides: Partial<AiRoutingScreenProps> = {}): AiRoutingScreenProps {
	return {
		providers: [LOCAL, CLOUD],
		removed: [],
		accounts: [{ account: account("email"), routing: routing() }],
		can: EVERYTHING,
		intents: intents(),
		...overrides,
	};
}

const allowed: AiRoutingScreenProps["accounts"] = [
	{ account: account("email"), routing: routing([SINCE], CLOUD.id) },
];
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const press = (name: string): Promise<void> =>
	act(async () => {
		fireEvent.click(button(name));
	});
const section = (name: string): HTMLElement => screen.getByRole("region", { name });
/** The row of one provider under one account. */
const row = (provider: RoutingProvider, name = MAIL): HTMLElement => {
	const found = within(section(name))
		.getAllByRole("listitem")
		.find((item) => item.querySelector("bdi")?.textContent === provider.name);
	if (found === undefined) throw new Error("DYTEST row not found");
	return found;
};
const state = (provider: RoutingProvider, name?: string): string | null =>
	within(row(provider, name)).getAllByRole("status")[0]?.textContent ?? null;
const described = (element: HTMLElement): string | null | undefined =>
	document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent;
const calls = (made: ReturnType<typeof intents>): number =>
	Object.values(made).reduce((sum, intent) => sum + intent.mock.calls.length, 0);

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("where an account's content may go", () => {
	it("is this computer only until the owner allows more, for Gmail and for Slack", () => {
		const accounts = [
			{ account: account("email"), routing: routing() },
			{ account: account("chat"), routing: routing() },
		];
		render(<AiRoutingScreen {...props({ accounts })} />);
		for (const name of [MAIL, CHAT]) {
			expect(section(name).textContent).toContain("may go to: this computer only");
			expect(state(LOCAL, name)).toMatch(/^Allowed by default/);
			expect(state(CLOUD, name)).toBe("Not allowed");
		}
		expect(within(row(LOCAL)).queryByRole("button", { name: /^(?:Allow|Stop)/ })).toBeNull();
	});

	it.each<[string, RoutingAccount["routing"]]>([
		["tells", routing()],
		["doesn't tell", null],
	])(
		"is no provider while none is set up, also where the hub %s what the account allows",
		async (_case, known) => {
			const accounts = [{ account: account("email"), routing: known }];
			const none = { accounts, providers: [] };
			const text = `${MAIL}No AI provider is set up yet, so none gets this account's content.`;
			const { rerender } = render(<AiRoutingScreen {...props(none)} />);
			expect(section(MAIL).textContent).toBe(`${text}Set up an AI provider`);
			const list = screen.getByRole("heading", { name: "AI providers" });
			await press("Set up an AI provider");
			expect(document.activeElement).toBe(list);
			// The button goes away once another device has added the first provider.
			const elsewhere = button("Add a provider: Messages API");
			for (const movedOn of [false, true]) {
				rerender(<AiRoutingScreen {...props(none)} />);
				(movedOn ? elsewhere : button("Set up an AI provider")).focus();
				rerender(<AiRoutingScreen {...props({ accounts })} />);
				expect(section(MAIL).textContent).not.toContain("Set up an AI provider");
				expect(document.activeElement).toBe(movedOn ? elsewhere : list);
			}
			rerender(<AiRoutingScreen {...props({ ...none, can: { ...EVERYTHING, add: false } })} />);
			expect(section(MAIL).textContent).toBe(text);
		},
	);

	it.each<[string, NonNullable<RoutingAccount["routing"]>, string]>([
		["allows", routing([SINCE]), "may go to: this computer, a provider this page can't show"],
		["chose", routing([], CLOUD.id), "A provider this page can't show drafts for this account."],
	])(
		"isn't called none while the list lacks a provider that the owner %s",
		(_case, known, text) => {
			const accounts = [{ account: account("email"), routing: known }];
			render(<AiRoutingScreen {...props({ accounts, providers: [] })} />);
			expect(section(MAIL).textContent).toContain(text);
			expect(section(MAIL).textContent).not.toContain("none gets this account's content");
		},
	);

	it("is left open only where the hub gave no answer for the account", () => {
		const accounts = [{ account: account("email"), routing: null }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(section(MAIL).textContent).toBe(
			`${MAIL}DraftYak can't tell which providers may get this account's content. Try again later.`,
		);
	});

	it("names each provider the owner allowed for that account only, and since when", () => {
		const accounts = [...allowed, { account: account("chat"), routing: routing() }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(section(MAIL).textContent).toContain("this computer, DYTEST cloud on the internet");
		expect(state(CLOUD)).toBe(`Allowed since ${TIME.text}`);
		expect(row(CLOUD).querySelector("time")?.dateTime).toBe(TIME.dateTime);
		expect(state(LOCAL)).toMatch(/^Allowed by default/);
		expect(section(CHAT).textContent).toContain("this computer only");
		expect(state(CLOUD, CHAT)).toBe("Not allowed");
	});

	it.each<[NonNullable<RoutingPermission["lapsed"]>, Partial<RoutingProvider>, string]>([
		["provider", { destination: "cloud" }, `its address leads somewhere else now. ${AGAIN}`],
		["account", {}, "this account has changed since."],
		["device", {}, "the device you used can't allow providers any more."],
		[
			"other",
			{},
			"the hub doesn't accept that now. The hub keeps that permission, and it can count again.",
		],
	])(
		"no longer calls a provider allowed that lapsed for the reason %s, and offers to allow it again",
		async (lapsed, facts, reason) => {
			const made = intents();
			const accounts = [
				{ account: account("email"), routing: routing([{ ...SINCE, lapsed }], null) },
			];
			const providers = [LOCAL, { ...CLOUD, ...facts }];
			render(<AiRoutingScreen {...props({ accounts, intents: made, providers })} />);
			expect(section(MAIL).textContent).toContain("may go to: this computer only");
			expect(state(CLOUD)).toBe(`No longer allowed. You allowed it on ${TIME.text}, but ${reason}`);
			// The hub takes the account and the device only forward, so these can't count again.
			const gone = lapsed === "account" || lapsed === "device";
			expect(screen.queryByRole("button", { name: STOP }) === null).toBe(gone);
			await press(ALLOW);
			fireEvent.click(screen.getByRole("checkbox"));
			await press(CONTINUE);
			expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
		},
	);

	it.each<[RoutingProvider["destination"], string]>([
		["local", "on this computer"],
		["local-network", "on your local network"],
		["cloud-no-train", "on the internet"],
		["cloud", "on the internet"],
		["cloud-consumer-plan", "on the internet"],
		["mcp-client", "somewhere the hub couldn't check"],
		[null, "somewhere the hub looks up before each draft"],
	])("says where a provider with the destination %s is", (destination, where) => {
		const provider = { ...CLOUD, destination };
		render(<AiRoutingScreen {...props({ accounts: allowed, providers: [provider] })} />);
		const named = `DYTEST cloud, ${where}, at ${CLOUD.endpoint}`;
		expect(section("AI providers").textContent).toContain(named);
		expect(row(provider).textContent).toContain(named);
		expect(section(MAIL).textContent).toContain(`this computer, DYTEST cloud ${where}`);
	});

	it.each<[RoutingProvider["training"], string]>([
		["no-train", "You told DraftYak that it doesn't train on your content."],
		["may-train", "It may train on what it gets."],
	])(
		"lists what a provider with the training answer %s does with the content",
		(training, text) => {
			render(<AiRoutingScreen {...props({ providers: [{ ...CLOUD, training }] })} />);
			expect(
				within(section("AI providers")).getByRole("listitem").querySelector("p")?.textContent,
			).toBe(`DYTEST cloud, on the internet, at ${CLOUD.endpoint}. ${text}`);
		},
	);

	it("tells two mailboxes with the same alias apart", async () => {
		const first = account("email");
		const second = Account.parse({ ...first, id: id(5), address: "second@example.invalid" });
		const accounts = [first, second].map((entry) => ({
			account: entry,
			routing: routing(),
		}));
		render(<AiRoutingScreen {...props({ accounts })} />);
		const name = "dytest-mail (Gmail, second@example.invalid)";
		expect(section(MAIL)).not.toBe(section(name));
		const allow = within(section(name)).getByRole("button", { name: ALLOW });
		expect(described(allow)).toBe(name);
		await act(async () => {
			fireEvent.click(allow);
		});
		expect(
			screen.getByRole("dialog", { name: `Allow DYTEST cloud to get content from ${name}` }),
		).toBeTruthy();
	});

	it("shows a public address as public when the provider calls itself local", () => {
		const fake: RoutingProvider = { ...CLOUD, name: "DYTEST local", destination: "cloud" };
		const { rerender } = render(<AiRoutingScreen {...props({ providers: [fake] })} />);
		expect(section("AI providers").textContent).toContain(
			"DYTEST local, on the internet, at https://models.example.invalid/v1/messages.",
		);
		expect(row(fake).textContent).toContain("DYTEST local, on the internet");
		expect(state(fake)).toBe("Not allowed");
		rerender(<AiRoutingScreen {...props({ accounts: allowed, providers: [fake] })} />);
		expect(section(MAIL).textContent).toContain("this computer, DYTEST local on the internet");
	});

	it("stops calling a provider local once the hub says its address is public", () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		const moved: RoutingProvider = { ...LOCAL, endpoint: CLOUD.endpoint, destination: "cloud" };
		rerender(<AiRoutingScreen {...props({ providers: [moved] })} />);
		expect(row(moved).textContent).toContain("DYTEST desk, on the internet");
		expect(state(moved)).toBe(
			"Not allowed, because a provider without an API key works only on this computer",
		);
	});

	it.each<[string, Partial<RoutingProvider>, string]>([
		["may train", { training: "may-train" }, ", because it may train on your content"],
		[
			"is local but may train",
			{ destination: "local", training: "may-train" },
			", because it may train on your content",
		],
		["is turned off", { state: "disabled" }, ", because it is turned off"],
		["is being removed", { state: "removing" }, ", because it is being removed"],
		[
			"is in the local network without encryption",
			{ ...NETWORK, mode: "none", endpoint: "http://192.168.0.2/v1/chat/completions" },
			", because the connection to its address isn't encrypted",
		],
		[
			"is a kind that this page doesn't set up",
			{ mode: "other" },
			". You can't allow this kind of provider on this page",
		],
		[
			"is public without encryption",
			{ endpoint: "http://models.example.invalid/" },
			", because the connection to its address isn't encrypted",
		],
		[
			"is public at an address of an unknown form",
			{ endpoint: "HTTP://models.example.invalid/" },
			", because the connection to its address isn't encrypted",
		],
		[
			"has no key and is on the local network",
			{ hosted: false, mode: "none", destination: "local-network" },
			", because a provider without an API key works only on this computer",
		],
		[
			"has no key and is on the internet",
			{ mode: "none" },
			", because a provider without an API key works only on this computer",
		],
		[
			"is hosted and leads to the local network",
			{ destination: "local-network" },
			", because this kind of provider works only on the internet",
		],
		[
			"is hosted and leads to this computer",
			{ destination: "local" },
			", because this kind of provider works only on the internet",
		],
		["is no destination for drafts", { destination: "mcp-client" }, ""],
		["needs terms this screen doesn't show", { destination: "cloud-consumer-plan" }, ""],
	])("offers no permission for a provider that %s", (_case, facts, reason) => {
		const provider = { ...CLOUD, ...facts };
		render(<AiRoutingScreen {...props({ providers: [provider] })} />);
		expect(state(provider)).toBe(`Not allowed${reason}`);
		expect(within(row(provider)).queryByRole("button")).toBeNull();
	});

	it("keeps showing a permission the hub refuses to use, and lets the owner withdraw it", async () => {
		const made = intents();
		const provider: RoutingProvider = { ...CLOUD, training: "may-train" };
		render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made, providers: [provider] })} />,
		);
		expect(section(MAIL).textContent).toContain("this computer, DYTEST cloud");
		expect(state(provider)).toMatch(/^Allowed since .*, but the hub sends it nothing now, because/);
		await press(STOP);
		expect(made.withdrawPermission).toHaveBeenCalledOnce();
	});

	it("says what ends a permission, and what only makes it wait", () => {
		render(<AiRoutingScreen {...props()} />);
		expect(document.body.textContent).toContain(
			"Once the account changes, or the provider's address or your answer about its training, " +
				"you have to allow it again. If the address only leads somewhere else for a while, your " +
				"permission waits until it leads back.",
		);
	});

	it("doesn't claim this computer only when a permission names an unlisted provider", () => {
		render(<AiRoutingScreen {...props({ accounts: allowed, providers: [LOCAL] })} />);
		expect(section(MAIL).textContent).toContain("this computer, a provider this page can't show");
	});

	it("offers no permission for an account that isn't active", () => {
		const accounts = [{ account: account("email", "paused"), routing: routing() }];
		const { rerender } = render(<AiRoutingScreen {...props({ accounts })} />);
		expect(within(row(CLOUD)).queryByRole("button")).toBeNull();
		const text =
			"Until it is, no provider gets its content and you can't allow one. " +
			"What you allowed before doesn't come back by itself: you have to allow it again.";
		expect(section(MAIL).textContent).toContain(text);
		rerender(<AiRoutingScreen {...props({ accounts, providers: [] })} />);
		expect(section(MAIL).textContent).toContain(text);
	});
});

describe("allowing a provider", () => {
	it("discloses who gets what, and shows the notice, before the approval window can open", async () => {
		render(<AiRoutingScreen {...props()} />);
		await press(ALLOW);
		expect(button(ALLOW).getAttribute("aria-expanded")).toBe("true");
		const panel = screen.getByRole("dialog", {
			name: `Allow DYTEST cloud to get content from ${MAIL}`,
		});
		expect(panel.textContent).toContain("messages of that conversation with their subjects");
		expect(panel.textContent).toContain(`DYTEST cloud, on the internet, at ${CLOUD.endpoint}`);
		expect(panel.textContent).toContain("This page can't approve anything.");
		expect(panel.textContent).toContain(
			"TrainingYou told DraftYak that DYTEST cloud doesn't train on your content. " +
				"DraftYak can't check that.",
		);
		expect(
			within(panel).getByRole("checkbox", { name: /^I turned off model training at DYTEST cloud/ }),
		).toBeTruthy();
		const steps = panel.querySelectorAll("dl, [type=checkbox], [role=note], [type=submit]");
		expect([...steps].map(({ tagName }) => tagName)).toEqual(["DL", "INPUT", "ASIDE", "BUTTON"]);
	});

	it("says what Slack sends", async () => {
		const made = intents();
		const accounts = [{ account: account("chat"), routing: routing() }];
		render(<AiRoutingScreen {...props({ accounts, intents: made })} />);
		await press("Allow DYTEST cloud for dytest-chat");
		const { textContent } = screen.getByRole("dialog");
		expect(textContent).toContain("messages of that thread with their channel, authors and times");
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(2), CLOUD.id);
	});

	it("asks the approval window once, and only after the training acknowledgement", async () => {
		const made = intents();
		let answer = (_answer: RoutingAnswer): void => {};
		made.requestPermission.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		await press(CONTINUE);
		expect(calls(made)).toBe(0);
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		// A submit that isn't prevented would reload the page.
		expect(fireEvent.submit(button(CONTINUE))).toBe(false);
		expect(button(CONTINUE).getAttribute("aria-disabled")).toBe("true");
		expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		await act(async () => answer("done"));
		expect(screen.getByRole("dialog").textContent).toContain(
			"The approval window was opened. Nothing changes until you confirm there.",
		);
		expect(state(CLOUD)).toBe("Not allowed");
		expect(calls(made)).toBe(1);
	});

	it.each<[string, Partial<RoutingProvider>]>([
		["address", { endpoint: "https://other.example.invalid/" }],
		["name", { name: "DYTEST other" }],
		["destination", { destination: "cloud" }],
	])("asks for the acknowledgement again when the %s changes", async (_fact, facts) => {
		const made = intents();
		const { rerender } = render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		rerender(
			<AiRoutingScreen {...props({ intents: made, providers: [{ ...CLOUD, ...facts }] })} />,
		);
		expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
		await press(CONTINUE);
		expect(calls(made)).toBe(0);
	});

	it("asks for the acknowledgement again when the account changes", async () => {
		const made = intents();
		const { rerender } = render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		const renamed = { ...account("email"), alias: "dytest-renamed" };
		const accounts = [{ account: renamed, routing: routing() }];
		rerender(<AiRoutingScreen {...props({ accounts, intents: made })} />);
		expect(screen.getByRole("dialog").textContent).toContain(
			"DYTEST cloud or this account has changed since you opened this. Check what it says now.",
		);
		expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
		await press(CONTINUE);
		expect(calls(made)).toBe(0);
	});

	it("keeps the acknowledgement with its account and provider when the lists change order", async () => {
		const made = intents();
		const mail = { account: account("email"), routing: routing() };
		const chat = { account: account("chat"), routing: routing() };
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: [mail, chat], intents: made })} />,
		);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		const reordered = { accounts: [chat, mail], providers: [CLOUD, LOCAL] };
		rerender(<AiRoutingScreen {...props({ ...reordered, intents: made })} />);
		await press(CONTINUE);
		expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
	});

	it("closes the panel when the provider can no longer be allowed", async () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		await press(ALLOW);
		const unchecked: RoutingProvider = { ...CLOUD, training: "may-train" };
		rerender(<AiRoutingScreen {...props({ providers: [unchecked] })} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		// The Allow button is gone too, so the row's status line takes the focus.
		expect(document.activeElement).toBe(within(row(unchecked)).getByRole("status"));
		rerender(<AiRoutingScreen {...props()} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		// A button that goes away without the focus moves nothing.
		const elsewhere = button("Add a provider: Messages API");
		elsewhere.focus();
		rerender(<AiRoutingScreen {...props({ providers: [unchecked] })} />);
		expect(document.activeElement).toBe(elsewhere);
	});

	it("turns into the way to stop once the hub has the permission, and moves no other focus", async () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		const elsewhere = button("Add a provider: Messages API");
		for (const movedOn of [false, true]) {
			rerender(<AiRoutingScreen {...props()} />);
			await press(ALLOW);
			if (movedOn) elsewhere.focus();
			rerender(<AiRoutingScreen {...props({ accounts: allowed })} />);
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(document.activeElement).toBe(movedOn ? elsewhere : button(STOP));
		}
	});

	it.each<[string, (made: ReturnType<typeof intents>) => void, string]>([
		[
			"didn't answer",
			(made) => made.requestPermission.mockRejectedValueOnce(new Error("DYTEST raw detail")),
			"DraftYak couldn't confirm that the approval window was opened. If you don't see it, try again.",
		],
		[
			"refused",
			(made) => made.requestPermission.mockResolvedValueOnce("refused"),
			"The hub refused to open the approval window. This device may not have the right to ask for it.",
		],
		[
			"has something else than the page showed",
			(made) => made.requestPermission.mockResolvedValueOnce("changed"),
			"Something about this provider or account has changed, so nothing was opened. Check what this page shows now, then try again.",
		],
	])("says so when the hub %s, and lets the owner try again", async (_case, fail, text) => {
		const made = intents();
		fail(made);
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		expect(screen.getByRole("alert").textContent).toBe(text);
		expect(document.body.textContent).not.toContain("DYTEST raw detail");
		await press(CONTINUE);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(made.requestPermission).toHaveBeenCalledTimes(2);
	});

	it("forgets a request once the provider changes or the permission was given", async () => {
		const made = intents();
		const { rerender } = render(<AiRoutingScreen {...props({ intents: made })} />);
		const askAgain = async (): Promise<void> => {
			fireEvent.click(screen.getByRole("checkbox"));
			await press(CONTINUE);
		};
		await press(ALLOW);
		made.requestPermission.mockReturnValueOnce(new Promise(() => {}));
		await askAgain();
		const renamed = [{ ...CLOUD, endpoint: "https://other.example.invalid/" }];
		rerender(<AiRoutingScreen {...props({ intents: made, providers: renamed })} />);
		await askAgain();
		expect(made.requestPermission).toHaveBeenCalledTimes(2);
		expect(screen.getByRole("dialog").textContent).toContain("The approval window was opened.");
		const given = { accounts: allowed, intents: made, providers: renamed };
		rerender(<AiRoutingScreen {...props(given)} />);
		rerender(<AiRoutingScreen {...props({ intents: made, providers: renamed })} />);
		await press(ALLOW);
		expect(screen.getByRole("dialog").textContent).not.toContain("The approval window was opened.");
	});

	it("keeps a request while the panel is closed: no second one, and no lost failure", async () => {
		const made = intents();
		let fail = (_error: Error): void => {};
		made.requestPermission.mockReturnValue(new Promise((_, reject) => (fail = reject)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		for (const _time of [1, 2]) {
			await press(ALLOW);
			fireEvent.click(screen.getByRole("checkbox"));
			await press(CONTINUE);
			await press("Close");
		}
		expect(made.requestPermission).toHaveBeenCalledOnce();
		expect(row(CLOUD).textContent).toContain("Opening the approval window");
		await act(async () => fail(new Error("DYTEST late")));
		expect(within(row(CLOUD)).getByRole("alert").textContent).toContain("couldn't confirm");
		await press(ALLOW);
		await press("Close");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("doesn't show an old success when the owner asks again", async () => {
		const made = intents();
		let answer = (_answer: RoutingAnswer): void => {};
		made.requestPermission.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		await press("Close");
		await act(async () => answer("done"));
		await press(ALLOW);
		expect(screen.getByRole("dialog").textContent).not.toContain("The approval window was opened.");
		expect(button("Cancel")).toBeTruthy();
	});
});

describe("stopping", () => {
	it.each<[string, Partial<RoutingProvider>, string, string]>([
		[
			"leads into the local network now",
			{ destination: "local-network" },
			"Not allowed, because this kind of provider works only on the internet",
			` ${AGAIN}`,
		],
		[
			"is on this computer now",
			{ hosted: false, mode: "none", destination: "local" },
			"Allowed by default, because it runs on this computer",
			` ${AGAIN}`,
		],
		["is being removed", { state: "removing" }, "Not allowed, because it is being removed", ""],
	])(
		"withdraws a permission that the hub still keeps for a provider that %s",
		async (_case, facts, text, again) => {
			const made = intents();
			const lapsed = [
				{
					account: account("email"),
					routing: routing([{ ...SINCE, lapsed: "provider" }], null),
				},
			] as const;
			const provider = { ...CLOUD, ...facts };
			render(
				<AiRoutingScreen {...props({ accounts: lapsed, intents: made, providers: [provider] })} />,
			);
			expect(state(provider)).toBe(`${text}. You allowed it on ${TIME.text}.${again}`);
			expect(screen.queryByRole("button", { name: ALLOW })).toBeNull();
			expect(described(button(STOP))).toBe(MAIL);
			await press(STOP);
			expect(made.withdrawPermission).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
			expect(calls(made)).toBe(1);
		},
	);

	it("still reports a failed stop when the permission lapsed meanwhile", async () => {
		const made = intents();
		let fail = (_error: Error): void => {};
		made.withdrawPermission.mockReturnValue(new Promise((_, reject) => (fail = reject)));
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />,
		);
		await press(STOP);
		const accounts: AiRoutingScreenProps["accounts"] = [
			{
				account: account("email"),
				routing: routing([{ ...SINCE, lapsed: "provider" }], null),
			},
		];
		rerender(<AiRoutingScreen {...props({ accounts, intents: made })} />);
		expect(state(CLOUD)).toBe("Withdrawing the permission");
		expect(button(STOP).getAttribute("aria-disabled")).toBe("true");
		await act(async () => fail(new Error("DYTEST late")));
		expect(within(row(CLOUD)).getByRole("alert").textContent).toContain("Try again.");
	});

	it("withdraws at once, without the approval window, and keeps the focus", async () => {
		const made = intents();
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />,
		);
		button(STOP).focus();
		await press(STOP);
		expect(made.withdrawPermission).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
		expect(calls(made)).toBe(1);
		expect(screen.queryByRole("dialog")).toBeNull();
		rerender(<AiRoutingScreen {...props({ intents: made })} />);
		expect(state(CLOUD)).toBe("Not allowed");
		expect(document.activeElement).toBe(button(ALLOW));
	});

	it("keeps the focus in the row when the provider can't be allowed again", async () => {
		const paused = account("email", "paused");
		const { rerender } = render(
			<AiRoutingScreen
				{...props({ accounts: [{ account: paused, routing: routing([SINCE]) }] })}
			/>,
		);
		button(STOP).focus();
		await press(STOP);
		rerender(
			<AiRoutingScreen {...props({ accounts: [{ account: paused, routing: routing() }] })} />,
		);
		expect(within(row(CLOUD)).queryByRole("button")).toBeNull();
		expect(document.activeElement).toBe(within(row(CLOUD)).getByRole("status"));
	});

	it.each<[string, (made: ReturnType<typeof intents>) => void, string]>([
		[
			"doesn't answer",
			(made) => made.withdrawPermission.mockRejectedValue(new Error("DYTEST raw detail")),
			`DraftYak couldn't confirm that the permission was withdrawn, so DYTEST cloud may still get content from ${MAIL}. Try again.`,
		],
		[
			"refuses",
			(made) => made.withdrawPermission.mockResolvedValue("refused"),
			`The hub refused to withdraw the permission, so DYTEST cloud may still get content from ${MAIL}. This device may not have the right to change it.`,
		],
	])(
		"says that content may still go there when the hub %s, until the permission is gone",
		async (_case, fail, text) => {
			const made = intents();
			fail(made);
			const { rerender } = render(
				<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />,
			);
			await press(STOP);
			expect(screen.getByRole("alert").textContent).toBe(text);
			expect(document.body.textContent).not.toContain("DYTEST raw detail");
			rerender(<AiRoutingScreen {...props({ intents: made })} />);
			rerender(<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />);
			expect(screen.queryByRole("alert")).toBeNull();
		},
	);

	it("says so when the hub doesn't know the permission", async () => {
		const made = intents();
		made.withdrawPermission.mockResolvedValue("changed");
		render(<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />);
		await press(STOP);
		expect(screen.getByRole("alert").textContent).toBe(
			"The hub doesn't know this permission. Check what this page shows now.",
		);
	});

	it("isn't held up or described by the late answer to an earlier stop", async () => {
		const made = intents();
		let fail = (_error: Error): void => {};
		made.withdrawPermission
			.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
			.mockReturnValueOnce(new Promise(() => {}));
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />,
		);
		await press(STOP);
		expect(state(CLOUD)).toBe("Withdrawing the permission");
		expect(button(STOP).getAttribute("aria-disabled")).toBe("true");
		const newer = [{ account: account("email"), routing: routing([{ ...SINCE, since: 1 }], null) }];
		rerender(<AiRoutingScreen {...props({ accounts: newer, intents: made })} />);
		expect(state(CLOUD)).toMatch(/^Allowed since /);
		await press(STOP);
		await act(async () => fail(new Error("DYTEST late")));
		expect(state(CLOUD)).toBe("Withdrawing the permission");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(made.withdrawPermission).toHaveBeenCalledTimes(2);
	});
});

const field = (name: RegExp | string): HTMLInputElement =>
	screen.getByRole<HTMLInputElement>("textbox", { name });
const type = (name: RegExp | string, value: string): void => {
	fireEvent.change(field(name), { target: { value } });
};
const pick = (name: string, value: string): void => {
	fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
};
const answerTraining = (answer: RegExp): void => {
	fireEvent.click(screen.getByRole("radio", { name: answer }));
};
const NO = /^No\./;
const MAY = /^It may/;
const NAME = /^Name/;
const MODEL = /^Model/;
const ADD_KEYED = "Add it and open the approval window";
const ADD_SERVER = "Add a provider: Chat Completions API";
const alerts = (): string[] => screen.queryAllByRole("alert").map((node) => node.textContent ?? "");
/** Whether the open form says who gets the messages at an address, and which address to write. */
const hints = (): boolean[] =>
	[
		"For each draft, whatever program listens at that address gets the conversation. The hub " +
			"can't tell whether it is your model server.",
		"For a server on this computer, write its number, 127.0.0.1, and not a name. The hub " +
			"doesn't read this computer's own list of names.",
	].map((text) => screen.getByRole("dialog").textContent?.includes(text) ?? false);

function fill(name = "DYTEST new"): void {
	type(NAME, name);
	type(MODEL, "dytest-model");
	answerTraining(NO);
}

describe("adding a provider", () => {
	it.each(PROVIDER_CHOICES)("adds nothing when the owner cancels $label", async (choice) => {
		const made = intents();
		const name = `Add a provider: ${choice.label}`;
		render(<AiRoutingScreen {...props({ intents: made })} />);
		for (const leave of [
			() => fireEvent.click(button("Cancel")),
			() => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }),
		]) {
			await press(name);
			expect(document.activeElement).toBe(screen.getByRole("heading", { name }));
			expect(screen.getByRole("dialog", { name }).contains(screen.getByRole("note"))).toBe(true);
			await act(async () => {
				leave();
			});
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(document.activeElement).toBe(button(name));
		}
		expect(calls(made)).toBe(0);
	});

	it.each([
		{ label: "Messages API", plugin: "ai-messages-api", profile: "messages-api-v1" },
		{ label: "Responses API", plugin: "ai-responses-api", profile: "responses-api-v1" },
	])(
		"adds $label with what the owner filled in, and has no field for a key",
		async ({ label, plugin, profile }) => {
			const made = intents();
			const { rerender } = render(<AiRoutingScreen {...props({ intents: made })} />);
			await press(`Add a provider: ${label}`);
			const panel = screen.getByRole("dialog");
			expect(panel.textContent).toContain("This page never sees one");
			expect(panel.textContent).toContain("until you also allow it for an account");
			const before = section("AI providers").textContent;
			expect(before).toContain(
				"You enter or replace the key in the approval window of the DraftYak desktop app, never on this page.",
			);
			expect(before).not.toContain("This isn't available in this version of DraftYak.");
			const fields = [...panel.querySelectorAll("input, textarea, select")];
			expect(fields.map((element) => element.getAttribute("type"))).toEqual([
				"text",
				"text",
				"radio",
				"radio",
			]);
			expect(panel.textContent).not.toMatch(/password|secret/i);
			fill();
			await press(ADD_KEYED);
			expect(made.addProvider).toHaveBeenCalledExactlyOnceWith({
				name: "DYTEST new",
				pluginId: plugin,
				profile,
				model: "dytest-model",
				training: "no-train",
				server: null,
			});
			expect(calls(made)).toBe(1);
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(document.activeElement).toBe(button(`Add a provider: ${label}`));
			const { textContent } = section("AI providers");
			expect(textContent).not.toContain("was added");
			rerender(<AiRoutingScreen {...props({ intents: made, providers: [ADDED] })} />);
			expect(section("AI providers").textContent).toContain(
				"DYTEST new was added, and the approval window for its key was opened. If you didn't " +
					"enter the key there, use its button above.",
			);
			rerender(<AiRoutingScreen {...props({ intents: made })} />);
			expect(section("AI providers").textContent).toBe(textContent);
		},
	);

	it("adds nothing before the name, the model and the answer about training are there", async () => {
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		await press(ADD_KEYED);
		type(NAME, "DYTEST new");
		type(MODEL, "dytest-model");
		await press(ADD_KEYED);
		expect(calls(made)).toBe(0);
		// The answer is never given for the owner.
		expect(screen.getAllByRole<HTMLInputElement>("radio").some(({ checked }) => checked)).toBe(
			false,
		);
		for (const wrong of [" DYTEST", "DYTEST ", "D\u00fctest", ""]) {
			type(NAME, wrong);
			expect(field(NAME).validity.valid).toBe(false);
		}
		for (const wrong of ["two words", "m\u00f6del", ""]) {
			type(MODEL, wrong);
			expect(field(MODEL).validity.valid).toBe(false);
		}
		answerTraining(MAY);
		expect(screen.getByRole("dialog").textContent).toContain(
			"The hub sends nothing to this provider until you can answer no.",
		);
	});

	it.each([
		["http://127.0.0.1:11434", "json_schema", "http://127.0.0.1:11434/v1/chat/completions"],
		["http://127.0.0.1:11434", "ollama", "http://127.0.0.1:11434/api/chat"],
		["http://127.0.0.1:1234", "json_object", "http://127.0.0.1:1234/v1/chat/completions"],
		["http://127.0.0.1:8080", "json_schema", "http://127.0.0.1:8080/v1/chat/completions"],
		["http://127.0.0.1:9931", "json_schema", "http://127.0.0.1:9931/v1/chat/completions"],
		["http://127.0.0.1:8000", "json_schema", "http://127.0.0.1:8000/v1/chat/completions"],
	])("adds the server %s with the format %s", async (origin, format, endpoint) => {
		const made = intents();
		made.addProvider.mockResolvedValue("added");
		render(<AiRoutingScreen {...props({ intents: made, providers: [ADDED] })} />);
		await press(ADD_SERVER);
		pick("Server", origin);
		pick("Answer format", format);
		fill();
		await press("Add it");
		expect(made.addProvider.mock.calls[0]?.[0].server).toEqual({
			endpoint,
			format,
			allowPlaintextLan: false,
		});
		expect(section("AI providers").textContent).toContain("DYTEST new was added.");
	});

	it("lets the accounts use a server on this computer only after the answer that it doesn't train", async () => {
		render(<AiRoutingScreen {...props()} />);
		await press(ADD_SERVER);
		const works =
			"It needs no API key and works only on this computer, the one your DraftYak hub runs on.";
		const told = (): string | undefined =>
			within(screen.getByRole("dialog"))
				.getByText((text) => text.startsWith(works))
				.textContent?.trim();
		expect(told()).toBe(works);
		answerTraining(MAY);
		expect(told()).toBe(
			`${works} Your accounts can't use it as long as it may train on your content.`,
		);
		answerTraining(NO);
		expect(told()).toBe(`${works} Your accounts may use it once it's added.`);
	});

	it("says who gets the messages at an address on this computer", async () => {
		render(<AiRoutingScreen {...props()} />);
		await press(ADD_SERVER);
		expect(hints()).toEqual([true, false]);
		pick("Server", "other");
		expect(hints()).toEqual([false, true]);
		for (const [typed, local] of [
			["http://127.0.0.1:9000", true],
			["https://192.168.0.2", false],
			[" http://[::1]:9000 ", true],
			["http://localhost:9000", false],
		] as const) {
			type("Address", typed);
			expect(hints()).toEqual([local, true]);
		}
		await press("Cancel");
		await press("Add a provider: Messages API");
		expect(hints()).toEqual([false, false]);
	});

	it.each([
		["https://192.168.0.2:8443", "https://192.168.0.2:8443/v1/chat/completions"],
		[" https://models.example.invalid/ ", "https://models.example.invalid/v1/chat/completions"],
		[
			"https://models.example.invalid/v1/chat/completions",
			"https://models.example.invalid/v1/chat/completions",
		],
	])("adds a server at %s and asks for its key", async (typed, endpoint) => {
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ADD_SERVER);
		pick("Server", "other");
		type("Address", typed);
		fill();
		await press(ADD_KEYED);
		expect(made.addProvider.mock.calls[0]?.[0].server?.endpoint).toBe(endpoint);
	});

	it.each([
		["models.example.invalid", /^This isn't an address/],
		["ftp://models.example.invalid", /^This isn't an address/],
		["https://user:pass@models.example.invalid", /^This isn't an address/],
		["https://models.example.invalid/?key=DYTEST", /^This isn't an address/],
		["https://models.example.invalid/#a", /^This isn't an address/],
		["https://models.example.invalid/api/chat", /^Leave out what comes after/],
		["http://192.168.0.2:11434", /unencrypted connection/],
		["http://127.0.0.1.example.invalid", /unencrypted connection/],
		["http://models.local", /unencrypted connection/],
		["http://localhost:11434", /instead of localhost/],
	])("refuses the address %s before anything is sent", async (typed, reason) => {
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ADD_SERVER);
		pick("Server", "other");
		type("Address", typed);
		fill();
		const submit = screen.getByRole("dialog").querySelector<HTMLElement>("[type=submit]");
		await act(async () => submit?.click());
		expect(calls(made)).toBe(0);
		expect(alerts()).toEqual([expect.stringMatching(reason)]);
		expect(document.activeElement).toBe(field("Address"));
		expect(field("Address").getAttribute("aria-invalid")).toBe("true");
		type("Address", "https://models.example.invalid");
		expect(alerts()).toEqual([]);
	});

	it.each<[ProviderAnswer | "unanswered", RegExp]>([
		["refused", /^The hub refused this\./],
		["invalid", /^The hub didn't accept this\. Check what you entered\.$/],
		["limit", /^The hub can't hold more AI providers\./],
		["unavailable", /^This isn't available in this version of DraftYak\.$/],
		["unanswered", /^DraftYak couldn't confirm that this was saved\./],
	])("keeps what the owner filled in when the answer is %s", async (answer, text) => {
		const made = intents();
		if (answer === "unanswered") made.addProvider.mockRejectedValueOnce(new Error("DYTEST raw"));
		else made.addProvider.mockResolvedValueOnce(answer);
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		fill();
		await press(ADD_KEYED);
		expect(alerts()).toEqual([expect.stringMatching(text)]);
		expect(document.body.textContent).not.toContain("DYTEST raw");
		expect(field(NAME).value).toBe("DYTEST new");
		await press(ADD_KEYED);
		expect(made.addProvider).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says that a provider exists whose key couldn't be asked for", async () => {
		const made = intents();
		made.addProvider.mockResolvedValue("key-missing");
		const { rerender } = render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		fill();
		await press(ADD_KEYED);
		expect(alerts()).toEqual([]);
		rerender(<AiRoutingScreen {...props({ intents: made, providers: [ADDED] })} />);
		expect(alerts()).toEqual([
			"DYTEST new was added, but the approval window for its key didn't open. It gets nothing " +
				"until you enter the key with its button above.",
		]);
		await press("Add a provider: Messages API");
		expect(alerts()).toEqual([]);
		expect(field(NAME).value).toBe("");
	});

	it("keeps each choice's request to itself, also while its panel is closed", async () => {
		const made = intents();
		let fail = (_error: Error): void => {};
		made.addProvider.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		fill();
		await press(ADD_KEYED);
		await press("Close");
		await press("Add a provider: Messages API");
		fill();
		await press(ADD_KEYED);
		expect(made.addProvider).toHaveBeenCalledOnce();
		await press("Add a provider: Responses API");
		expect(screen.getByRole("dialog").textContent).not.toContain("Adding the provider");
		fill("DYTEST second");
		await press(ADD_KEYED);
		expect(made.addProvider).toHaveBeenCalledTimes(2);
		expect(alerts()).toEqual([]);
		await act(async () => fail(new Error("DYTEST late")));
		expect(alerts()).toHaveLength(1);
	});

	it("offers only what can work without the approval window", async () => {
		const made = intents();
		const can = { ...EVERYTHING, approvalWindow: false };
		render(<AiRoutingScreen {...props({ can, intents: made, providers: [CLOUD, NETWORK] })} />);
		expect(document.body.textContent).toContain(
			"This page is open without the approval window of the DraftYak desktop app.",
		);
		expect(document.body.textContent).toContain(
			"Turn that plugin on once under Plugins in the desktop app, with your PIN.",
		);
		expect(screen.queryByRole("button", { name: /^(?:Allow|Enter the key)/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /(?:Messages|Responses) API$/ })).toBeNull();
		expect(openAddProvider({ plugin: "ai-messages-api", mode: "api-key" })).toBe(false);
		await press(ADD_SERVER);
		pick("Server", "other");
		type("Address", "https://192.168.0.2");
		fill();
		const reason =
			"A server on another computer needs an API key, and only the approval window of the desktop app takes one.";
		expect(screen.getByRole("dialog").textContent).toContain(reason);
		await press("Add it");
		expect(alerts()).toEqual([reason]);
		expect(calls(made)).toBe(0);
	});

	it("asks for no key that this version can't take, and adds nothing that needs one", async () => {
		const made = intents();
		const can = { ...EVERYTHING, enterKey: false };
		render(<AiRoutingScreen {...props({ can, intents: made, providers: [CLOUD] })} />);
		expect(screen.queryByRole("button", { name: /^Enter the key/ })).toBeNull();
		const { textContent } = section("AI providers");
		for (const what of ["Entering its key", "Adding a provider that needs your own API key"])
			expect(textContent).toContain(`${what}: This isn't available in this version of DraftYak.`);
		expect(textContent).not.toContain("You enter or replace the key");
		expect(screen.queryByRole("button", { name: /(?:Messages|Responses) API$/ })).toBeNull();
		expect(openAddProvider({ plugin: "ai-messages-api", mode: "api-key" })).toBe(false);
		await press(ADD_SERVER);
		pick("Server", "other");
		type("Address", "https://192.168.0.2");
		fill();
		const reason =
			"A server on another computer needs an API key, and this version of DraftYak can't take one.";
		expect(screen.getByRole("dialog").textContent).toContain(reason);
		expect(screen.getByRole("dialog").textContent).not.toContain("takes the key");
		await press("Add it");
		expect(alerts()).toEqual([reason]);
		expect(calls(made)).toBe(0);
	});

	it("doesn't let the owner allow what this version couldn't stop again", () => {
		const text = "You can't allow a provider here, because this version of DraftYak has no way";
		const can = { ...EVERYTHING, withdraw: false };
		const { rerender } = render(<AiRoutingScreen {...props({ can })} />);
		expect(document.body.textContent).toContain(text);
		expect(screen.queryByRole("button", { name: ALLOW })).toBeNull();
		expect(state(CLOUD)).toBe("Not allowed");
		for (const other of [
			EVERYTHING,
			{ ...can, approvalWindow: false },
			{ ...can, permissions: false },
		]) {
			rerender(<AiRoutingScreen {...props({ can: other })} />);
			expect(document.body.textContent).not.toContain(text);
		}
	});

	it("offers nothing that this version can't do", () => {
		const can: RoutingAbilities = {
			approvalWindow: true,
			enterKey: false,
			permissions: false,
			withdraw: false,
			choose: false,
			add: false,
			change: false,
			remove: false,
		};
		const accounts = [{ account: account("email"), routing: null }];
		render(<AiRoutingScreen {...props({ accounts, can })} />);
		expect(screen.queryByRole("button")).toBeNull();
		expect(section("AI providers").textContent).toContain(
			"Adding a provider: This isn't available in this version of DraftYak.",
		);
		expect(section("AI providers").textContent).not.toContain("Adding a provider that needs");
		expect(section(MAIL).textContent).toBe(
			`${MAIL}This version of DraftYak doesn't show which providers may get this account's content.`,
		);
	});

	it("opens from elsewhere only for a known plugin and mode while the screen is shown", () => {
		const request = { plugin: "ai-responses-api", mode: "api-key" };
		expect(openAddProvider(request)).toBe(false);
		const { unmount } = render(<AiRoutingScreen {...props()} />);
		let answers: boolean[] = [];
		act(() => {
			answers = [
				openAddProvider({ ...request, mode: "none" }),
				openAddProvider({ ...request, plugin: "DYTEST-plugin" }),
			];
		});
		expect(answers).toEqual([false, false]);
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => {
			answers = [openAddProvider(request)];
		});
		expect(answers).toEqual([true]);
		expect(screen.getByRole("dialog", { name: "Add a provider: Responses API" })).toBeTruthy();
		unmount();
		expect(openAddProvider(request)).toBe(false);
	});
});

describe("a provider of a plugin that came with a billing mode", () => {
	const PLAN: RoutingProvider = { ...CLOUD, mode: "dytest-plan" };
	const ADD_PLAN = "Add a provider: DYTEST plan";
	const releases: (() => void)[] = [];
	const addPlan = (): void => {
		const { mode } = PLAN;
		releases.push(
			addAiMode({
				provider: { mode, component: () => "DYTEST sign-in" },
				billing: { mode, label: "DYTEST plan", component: () => null },
				plugin: {
					id: "dytest-ai",
					label: "DYTEST plan",
					profiles: ["responses-plan-v1", "responses-api-v1"],
				},
			}),
		);
	};
	afterEach(() => {
		act(() => {
			for (const release of releases.splice(0)) release();
		});
	});

	it("is added with the plugin's first profile, asks for no key, and leads to its settings", async () => {
		addPlan();
		const made = intents();
		made.addProvider.mockResolvedValue("added");
		render(<AiRoutingScreen {...props({ intents: made, providers: [ADDED] })} />);
		await press(ADD_PLAN);
		const { textContent } = screen.getByRole("dialog");
		expect(textContent).toContain("This kind of provider needs no API key.");
		expect(textContent).not.toContain("works only on this computer");
		fill();
		await press("Add it");
		expect(made.addProvider).toHaveBeenCalledExactlyOnceWith({
			name: "DYTEST new",
			pluginId: "dytest-ai",
			profile: "responses-plan-v1",
			model: "dytest-model",
			training: "no-train",
			server: null,
		});
		expect(section("AI providers").textContent).toContain(
			"DYTEST new was added. Go on with its settings in the list above.",
		);
	});

	it("is shown with the plugin's own part, and allowed for an account like any other", async () => {
		addPlan();
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made, providers: [PLAN] })} />);
		expect(section("AI providers").textContent).toContain("DYTEST sign-in");
		expect(screen.queryByRole("button", { name: /^Enter the key/ })).toBeNull();
		expect(button("Change DYTEST cloud")).toBeTruthy();
		expect(state(PLAN)).toBe("Not allowed");
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(1), PLAN.id);
	});

	it("is offered once the plugin is there, and only with the approval window", () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		expect(screen.queryByRole("button", { name: ADD_PLAN })).toBeNull();
		act(addPlan);
		expect(button(ADD_PLAN)).toBeTruthy();
		// It has no key.
		rerender(<AiRoutingScreen {...props({ can: { ...EVERYTHING, enterKey: false } })} />);
		expect(button(ADD_PLAN)).toBeTruthy();
		rerender(<AiRoutingScreen {...props({ can: { ...EVERYTHING, approvalWindow: false } })} />);
		expect(screen.queryByRole("button", { name: ADD_PLAN })).toBeNull();
		expect(openAddProvider({ plugin: "dytest-ai", mode: PLAN.mode })).toBe(false);
	});
});

describe("an existing provider", () => {
	const change = "Change DYTEST network";
	const only = (overrides: Partial<AiRoutingScreenProps> = {}) =>
		props({ providers: [NETWORK], ...overrides });

	it("saves only what the owner changed, for the revision that was shown", async () => {
		const made = intents();
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		expect(field(MODEL).value).toBe("dytest-cloud");
		type(MODEL, "dytest-next");
		await press("Save");
		expect(made.changeProvider).toHaveBeenCalledExactlyOnceWith(NETWORK.id, {
			configurationRevision: 7,
			model: "dytest-next",
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(section("AI providers").textContent).toContain("Saved.");
		await press(change);
		await press("Save");
		expect(made.changeProvider).toHaveBeenCalledOnce();
	});

	it("warns that a new address deletes the key, and asks for it only then", async () => {
		const made = intents();
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		const warning = "A new address deletes the API key that the hub keeps for this provider";
		expect(screen.getByRole("dialog").textContent).not.toContain(warning);
		pick("Server", "other");
		expect(screen.getByRole("dialog").textContent).toContain(warning);
		type("Address", "http://192.168.0.3");
		answerTraining(MAY);
		await press("Save");
		expect(alerts()).toEqual([expect.stringMatching(/unencrypted connection/)]);
		expect(calls(made)).toBe(0);
		type("Address", "https://192.168.0.3");
		answerTraining(MAY);
		await press("Save");
		expect(made.changeProvider).toHaveBeenCalledExactlyOnceWith(NETWORK.id, {
			configurationRevision: 7,
			training: "may-train",
			server: {
				endpoint: "https://192.168.0.3/v1/chat/completions",
				format: "json_schema",
				allowPlaintextLan: false,
			},
		});
		const needed = "Saved. The hub needs your API key for the new address.";
		expect(section("AI providers").textContent).toContain(needed);
		await press("Enter the key for DYTEST network");
		expect(section("AI providers").textContent).not.toContain("Saved.");
	});

	/** Whether "No" and "It may" are chosen. */
	const answers = (): boolean[] =>
		screen.getAllByRole<HTMLInputElement>("radio").map(({ checked }) => checked);

	it("asks about training again for a new address, and sends the same answer with it", async () => {
		const made = intents();
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		expect(answers()).toEqual([true, false]);
		pick("Server", "other");
		type("Address", "https://192.168.0.3");
		expect(answers()).toEqual([false, false]);
		await press("Save");
		fireEvent.submit(button("Save"));
		expect(calls(made)).toBe(0);
		answerTraining(NO);
		await press("Save");
		expect(made.changeProvider).toHaveBeenCalledExactlyOnceWith(NETWORK.id, {
			configurationRevision: 7,
			training: "no-train",
			server: {
				endpoint: "https://192.168.0.3/v1/chat/completions",
				format: "json_schema",
				allowPlaintextLan: false,
			},
		});
	});

	const AGAIN_WITH_PIN = "allow it again with your PIN and choose it again, for each account.";
	const AGAIN_HERE = "choose it again for each account.";
	const said = (): string | null => screen.getByRole("dialog").textContent;

	it("says that a new address ends the permissions, and what every account needs then", async () => {
		render(<AiRoutingScreen {...only()} />);
		await press(change);
		const ends =
			"It also ends every account's permission and choice for it, and the old address doesn't " +
			"bring them back. You answer about training again here, and then you ";
		expect(said()).not.toContain("It also ends");
		pick("Server", "http://127.0.0.1:8080");
		expect(said()).toContain(ends + AGAIN_HERE);
		pick("Server", "other");
		type("Address", "https://192.168.0.3");
		expect(said()).toContain(ends + AGAIN_WITH_PIN);
		type("Address", "https://192.168.0.2");
		expect(said()).not.toContain("It also ends");
	});

	it.each<[string, RoutingProvider, string]>([
		["on another computer", NETWORK, AGAIN_WITH_PIN],
		["on this computer", LOCAL, AGAIN_HERE],
	])(
		"says the same when a provider %s turns out to train on what it gets",
		async (_case, provider, again) => {
			render(<AiRoutingScreen {...props({ providers: [provider] })} />);
			await press(`Change ${provider.name}`);
			const ends =
				"This answer ends every account's permission and choice for this provider. If you can " +
				`answer no again later, that doesn't bring them back: you then ${again}`;
			expect(said()).not.toContain("This answer ends");
			answerTraining(MAY);
			expect(said()).toContain(ends);
			answerTraining(NO);
			expect(said()).not.toContain("This answer ends");
		},
	);

	it("announces no end when the answer about training was the same before", async () => {
		const providers: RoutingProvider[] = [{ ...NETWORK, training: "may-train" }];
		render(<AiRoutingScreen {...only({ providers })} />);
		await press(change);
		for (const answer of [NO, MAY]) {
			answerTraining(answer);
			expect(said()).not.toContain("This answer ends");
		}
	});

	it.each<[RoutingProvider["training"], boolean[]]>([
		["no-train", [true, false]],
		["may-train", [false, true]],
	])("brings the answer %s back with the old address", async (training, old) => {
		const made = intents();
		const providers = [{ ...NETWORK, training }];
		render(<AiRoutingScreen {...only({ intents: made, providers })} />);
		await press(change);
		pick("Server", "http://127.0.0.1:8080");
		expect(answers()).toEqual([false, false]);
		pick("Server", "");
		expect(answers()).toEqual(old);
		pick("Server", "other");
		expect(answers()).toEqual([false, false]);
		type("Address", "https://192.168.0.2");
		expect(answers()).toEqual(old);
		pick("Server", "");
		await press("Save");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(calls(made)).toBe(0);
	});

	it("counts an answer about training for no other address", async () => {
		render(<AiRoutingScreen {...only()} />);
		await press(change);
		pick("Server", "http://127.0.0.1:8080");
		answerTraining(NO);
		pick("Answer format", "json_object");
		expect(answers()).toEqual([true, false]);
		pick("Server", "http://127.0.0.1:1234");
		expect(answers()).toEqual([false, false]);
		pick("Server", "other");
		answerTraining(NO);
		type("Address", "https://192.168.0.3");
		expect(answers()).toEqual([false, false]);
	});

	it("neither warns nor asks for the key when only the answer format changes", async () => {
		const made = intents();
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		pick("Server", "other");
		type("Address", "https://192.168.0.2");
		pick("Answer format", "json_object");
		expect(screen.getByRole("dialog").textContent).not.toContain("A new address deletes");
		await press("Save");
		expect(made.changeProvider).toHaveBeenCalledExactlyOnceWith(NETWORK.id, {
			configurationRevision: 7,
			server: { endpoint: NETWORK.endpoint, format: "json_object", allowPlaintextLan: false },
		});
		const { textContent } = section("AI providers");
		expect(textContent).toContain("Saved.");
		expect(textContent).not.toContain("The hub needs your API key");
	});

	it("leaves another panel open when a late answer comes", async () => {
		const made = intents();
		let answer = (_answer: ProviderAnswer): void => {};
		const later = () => new Promise<ProviderAnswer>((resolve) => (answer = resolve));
		made.changeProvider.mockImplementation(later);
		made.addProvider.mockImplementation(later);
		render(<AiRoutingScreen {...only({ intents: made, providers: [NETWORK, ADDED] })} />);
		await press(change);
		type(MODEL, "dytest-next");
		await press("Save");
		await press("Remove DYTEST network");
		await act(async () => answer("done"));
		expect(screen.getByRole("dialog", { name: "Remove DYTEST network" })).toBeTruthy();
		expect(section("AI providers").textContent).toContain("Saved.");
		await press("Cancel");
		await press("Add a provider: Messages API");
		fill();
		await press(ADD_KEYED);
		await press("Add a provider: Responses API");
		await act(async () => answer("done"));
		expect(screen.getByRole("dialog", { name: "Add a provider: Responses API" })).toBeTruthy();
		expect(section("AI providers").textContent).toContain("DYTEST new was added");
	});

	it("says who gets the messages at a new address on this computer", async () => {
		render(<AiRoutingScreen {...only({ providers: [LOCAL] })} />);
		await press("Change DYTEST desk");
		expect(hints()).toEqual([false, false]);
		pick("Server", "http://127.0.0.1:1234");
		expect(hints()).toEqual([true, false]);
		pick("Server", "other");
		expect(hints()).toEqual([false, true]);
	});

	it("doesn't offer another address for a hosted provider", async () => {
		render(<AiRoutingScreen {...props({ providers: [CLOUD] })} />);
		await press("Change DYTEST cloud");
		expect(screen.queryByRole("combobox")).toBeNull();
		expect(screen.getByRole("dialog").textContent).toContain("Its address is fixed.");
	});

	it("says why the form started over while the owner was filling it in", async () => {
		const made = intents();
		const { rerender } = render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		type(MODEL, "dytest-mine");
		field(MODEL).focus();
		expect(alerts()).toEqual([]);
		const newer = { ...NETWORK, revision: 8, model: "dytest-theirs" };
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [newer] })} />);
		expect(field(MODEL).value).toBe("dytest-theirs");
		const news =
			"DYTEST network has changed since you opened this, so the form started over with what the " +
			"hub has now.";
		expect(alerts()).toEqual([news]);
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: change }));
		// Nobody loses a focus that is elsewhere on the page.
		button("Remove DYTEST network").focus();
		const again = { ...newer, revision: 9 };
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [again] })} />);
		expect(document.activeElement).toBe(button("Remove DYTEST network"));
		made.changeProvider.mockResolvedValueOnce("invalid");
		type(MODEL, "dytest-mine");
		await press("Save");
		expect(alerts()).toEqual([news, expect.stringMatching(/^The hub didn't accept this\./)]);
		await press("Close");
		await press(change);
		expect(alerts()).toEqual([]);
	});

	it("doesn't take the owner's own change for one from elsewhere", async () => {
		const made = intents();
		let answer = (_answer: ProviderAnswer): void => {};
		made.changeProvider.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const { rerender } = render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		type(MODEL, "dytest-mine");
		await press("Save");
		const saved = { ...NETWORK, revision: 8, model: "dytest-mine" };
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [saved] })} />);
		expect(alerts()).toEqual([]);
		await act(async () => answer("done"));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(section("AI providers").textContent).toContain("Saved.");
	});

	it("starts over from the hub's facts when the provider was changed elsewhere", async () => {
		const made = intents();
		made.changeProvider.mockResolvedValue("changed");
		const { rerender } = render(<AiRoutingScreen {...only({ intents: made })} />);
		await press(change);
		type(MODEL, "dytest-mine");
		button("Save").focus();
		await press("Save");
		const newer = { ...NETWORK, revision: 8, model: "dytest-theirs" };
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [newer] })} />);
		expect(field(MODEL).value).toBe("dytest-theirs");
		expect(alerts()).toEqual([expect.stringMatching(/^This provider was changed elsewhere/)]);
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: change }));
		type(MODEL, "dytest-mine");
		await press("Save");
		expect(made.changeProvider).toHaveBeenLastCalledWith(NETWORK.id, {
			configurationRevision: 8,
			model: "dytest-mine",
		});
	});

	it("asks the approval window for the key, and says when it didn't open", async () => {
		const made = intents();
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press("Enter the key for DYTEST network");
		expect(made.enterKey).toHaveBeenCalledExactlyOnceWith(NETWORK.id);
		const comeBack = () => fireEvent.focus(window);
		expect(section("AI providers").textContent).toContain("The approval window was opened.");
		comeBack();
		expect(section("AI providers").textContent).not.toContain("The approval window was opened.");
		made.enterKey.mockResolvedValue("refused");
		await press("Enter the key for DYTEST network");
		comeBack();
		expect(alerts()).toEqual([
			expect.stringMatching(/^The hub refused to open the approval window/),
		]);
		expect(calls(made)).toBe(2);
	});

	it("removes a provider only after a second click, and shows the hub's notices", async () => {
		const made = intents();
		const { rerender } = render(<AiRoutingScreen {...only({ intents: made })} />);
		await press("Remove DYTEST network");
		expect(screen.getByRole("dialog").textContent).toContain(
			"The hub deletes this provider, its API key and every permission you gave for it.",
		);
		expect(calls(made)).toBe(0);
		button("Remove DYTEST network now").focus();
		await press("Remove DYTEST network now");
		expect(made.removeProvider).toHaveBeenCalledExactlyOnceWith(NETWORK.id);
		const removed = [
			{ id: NETWORK.id, name: NETWORK.name, notices: ["DYTEST_SESSION_OPEN"] },
			{ id: CLOUD.id, name: CLOUD.name, notices: [] },
		];
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [], removed })} />);
		const said = within(section("AI providers")).getAllByRole("status")[0];
		expect(said?.textContent).toBe(
			"DYTEST network was removed. The hub couldn't confirm that everything ended at the " +
				"provider (DYTEST_SESSION_OPEN). Check your account there. DYTEST cloud was removed.",
		);
		expect(document.activeElement).toBe(said);
		await press("Hide this note");
		expect(made.hideRemoved).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "AI providers" }));
		rerender(<AiRoutingScreen {...only({ intents: made, providers: [] })} />);
		expect(said?.textContent).toBe("");
		expect(screen.queryByRole("button", { name: "Hide this note" })).toBeNull();
	});

	it("says why an open form is gone when the provider was removed elsewhere", async () => {
		const { rerender } = render(<AiRoutingScreen {...only()} />);
		await press(change);
		field(MODEL).focus();
		const removed = [{ id: NETWORK.id, name: NETWORK.name, notices: [] }];
		rerender(<AiRoutingScreen {...only({ providers: [], removed })} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement?.textContent).toBe("DYTEST network was removed.");
	});

	it.each<[string, (made: ReturnType<typeof intents>) => void, RegExp]>([
		[
			"refuses",
			(made) => made.removeProvider.mockResolvedValue("refused"),
			/^The hub refused this\./,
		],
		[
			"doesn't answer",
			(made) => made.removeProvider.mockRejectedValue(new Error("DYTEST raw")),
			/^DraftYak couldn't confirm that DYTEST network was removed\./,
		],
		[
			"doesn't find it as it was",
			(made) => made.removeProvider.mockResolvedValue("changed"),
			/^DraftYak couldn't confirm that DYTEST network was removed\./,
		],
	])("keeps the provider when the hub %s", async (_case, fail, text) => {
		const made = intents();
		fail(made);
		render(<AiRoutingScreen {...only({ intents: made })} />);
		await press("Remove DYTEST network");
		await press("Remove DYTEST network now");
		expect(alerts()).toEqual([expect.stringMatching(text)]);
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("lets the owner finish a removal that got stuck, and nothing else", () => {
		render(<AiRoutingScreen {...only({ providers: [{ ...NETWORK, state: "removing" }] })} />);
		const names = within(section("AI providers"))
			.getAllByRole("button")
			.map(({ textContent }) => textContent);
		expect(names.filter((name) => name?.includes("DYTEST network"))).toEqual([
			"Finish removing DYTEST network",
		]);
	});

	it("allows a server in the local network, and one known by name, only with the permission", async () => {
		const named = { ...NETWORK, id: id(14), name: "DYTEST named", destination: null };
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made, providers: [NETWORK, named] })} />);
		for (const provider of [NETWORK, named]) {
			expect(state(provider)).toBe("Not allowed");
			await press(`Allow ${provider.name} for dytest-mail`);
			fireEvent.click(screen.getByRole("checkbox"));
			await press(CONTINUE);
			expect(made.requestPermission).toHaveBeenLastCalledWith(id(1), provider.id);
			await press("Close");
		}
	});

	it("says in an open panel that the facts have changed, and takes no focus from elsewhere", async () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		const changeTo = (revision: number): void =>
			rerender(<AiRoutingScreen {...props({ providers: [{ ...CLOUD, revision }] })} />);
		const box = () => screen.getByRole<HTMLInputElement>("checkbox");
		await press(ALLOW);
		expect(alerts()).toEqual([]);
		fireEvent.click(box());
		box().focus();
		changeTo(2);
		const news =
			"DYTEST cloud or this account has changed since you opened this. Check what it says now.";
		expect(alerts()).toEqual([news]);
		expect(box().checked).toBe(false);
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { name: `Allow DYTEST cloud to get content from ${MAIL}` }),
		);
		const elsewhere = button("Change DYTEST cloud");
		elsewhere.focus();
		fireEvent.click(box());
		changeTo(3);
		expect(alerts()).toEqual([news]);
		expect(box().checked).toBe(false);
		expect(document.activeElement).toBe(elsewhere);
	});
});

describe("the provider that drafts", () => {
	const draft = "Draft with DYTEST cloud for dytest-mail";
	const permitted = (providerId: string | null) => [
		{ account: account("email"), routing: routing([SINCE], providerId) },
	];

	it("is named, and only one that the account may use can take its place", async () => {
		const made = intents();
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: permitted(LOCAL.id), intents: made })} />,
		);
		expect(section(MAIL).textContent).toContain("DYTEST desk drafts for this account.");
		expect(screen.queryByRole("button", { name: /^Draft with DYTEST desk/ })).toBeNull();
		button(draft).focus();
		await press(draft);
		expect(made.chooseProvider).toHaveBeenCalledExactlyOnceWith(id(1), CLOUD.id);
		rerender(<AiRoutingScreen {...props({ accounts: permitted(CLOUD.id), intents: made })} />);
		expect(section(MAIL).textContent).toContain("DYTEST cloud drafts for this account.");
		expect(document.activeElement).toBe(within(row(CLOUD)).getAllByRole("status")[0]);
		rerender(<AiRoutingScreen {...props({ intents: made })} />);
		expect(section(MAIL).textContent).toContain("No AI provider drafts for this account.");
		expect(screen.queryByRole("button", { name: draft })).toBeNull();
	});

	it.each<[NonNullable<RoutingAccount["routing"]>["refusal"], string]>([
		["not-chosen", "No AI provider drafts for this account."],
		["account", "No AI provider drafts for this account, because it isn't active."],
		[
			"provider",
			"because the one you chose isn't in use any more, or its address leads somewhere else now.",
		],
		["not-allowed", "because the one you chose isn't allowed for it now."],
		["unavailable", "The hub can't tell which AI provider drafts for this account."],
	])("is missing for the reason %s", (refusal, text) => {
		const accounts = [{ account: account("email"), routing: { ...routing(), refusal } }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(section(MAIL).textContent).toContain(text);
	});

	it("is said to draft without being asked where it does", () => {
		const automatic = { ...routing([SINCE], CLOUD.id), automatic: true };
		const accounts = [{ account: account("email"), routing: automatic }];
		render(<AiRoutingScreen {...props({ accounts, providers: [CLOUD] })} />);
		expect(section(MAIL).textContent).toContain(
			"DYTEST cloud drafts for this account, also without being asked.",
		);
	});

	it("can't be one without a model", () => {
		const providers = [{ ...CLOUD, model: null }];
		render(<AiRoutingScreen {...props({ accounts: permitted(null), providers })} />);
		expect(section("AI providers").textContent).toContain("It has no model yet");
		expect(screen.queryByRole("button", { name: draft })).toBeNull();
	});

	it.each<[RoutingAnswer | "unanswered", RegExp]>([
		["refused", /^The hub refused to draft with this provider\./],
		["changed", /^Something about this provider or account has changed, so this provider doesn't/],
		["unavailable", /^This isn't available in this version of DraftYak\.$/],
		["unanswered", /^DraftYak couldn't confirm that this provider drafts/],
	])("stays what it was when the answer is %s", async (answer, text) => {
		const made = intents();
		if (answer === "unanswered") made.chooseProvider.mockRejectedValue(new Error("DYTEST raw"));
		else made.chooseProvider.mockResolvedValue(answer);
		render(<AiRoutingScreen {...props({ accounts: permitted(null), intents: made })} />);
		await press(draft);
		expect(alerts()).toEqual([expect.stringMatching(text)]);
	});
});

describe("provider slots and text", () => {
	it("gives each registered slot the instance id and nothing else", () => {
		expect(providerSlots.map(({ mode }) => mode)).toEqual(["api-key"]);
		for (const slot of providerSlots) {
			const component = vi.spyOn(slot, "component");
			render(<AiRoutingScreen {...props({ providers: [{ ...CLOUD, mode: slot.mode }] })} />);
			expect(component).toHaveBeenCalled();
			for (const [received] of component.mock.calls)
				expect(received).toStrictEqual({ instanceId: CLOUD.id });
		}
	});

	it("shows a provider's name and address as text only", async () => {
		const provider: RoutingProvider = { ...CLOUD, name: MARKUP, endpoint: `https://x/${MARKUP}` };
		const accounts = [...allowed, { account: account("chat"), routing: routing() }];
		render(<AiRoutingScreen {...props({ accounts, providers: [provider] })} />);
		for (const name of [MAIL, CHAT])
			await act(async () => {
				const [first] = within(row(provider, name)).getAllByRole("button");
				if (first !== undefined) fireEvent.click(first);
			});
		expect(section("AI providers").textContent).toContain(`${MARKUP}, on the internet, at `);
		expect(screen.getByRole("dialog").textContent).toContain(`Allow ${MARKUP} to get content`);
		expect(document.querySelectorAll("img, a, script, iframe")).toHaveLength(0);
		expect(state(provider)).toMatch(/^Allowed since /);
	});
});

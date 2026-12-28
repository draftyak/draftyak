import { Account } from "@draftyak/protocol/entities/account";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { displayTime } from "../../inbox/presentation.ts";
import {
	type AiRoutingIntents,
	AiRoutingScreen,
	type AiRoutingScreenProps,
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
	mode: "none",
	endpoint: "http://127.0.0.1:8080/v1/chat/completions",
	destination: "local",
	training: "no-train",
};
const CLOUD: RoutingProvider = {
	id: id(12),
	name: "DYTEST cloud",
	mode: "api-key",
	endpoint: "https://models.example.invalid/v1/messages",
	destination: "cloud-no-train",
	training: "no-train",
};
const ALLOW = "Allow DYTEST cloud for dytest-mail";
const STOP = "Stop allowing DYTEST cloud for dytest-mail";
const CONTINUE = "Continue in the approval window";
const SINCE: RoutingPermission = { providerId: CLOUD.id, since: 0, lapsed: null };
const AGAIN =
	"The hub keeps that permission, and it counts again if the provider goes back to what it was.";
const TIME = displayTime(0);
const MAIL = "dytest-mail (Gmail, owner@example.invalid)";
const CHAT = "dytest-chat (Slack, workspace T0DYTEST)";
const MARKUP = '<img src=x onerror="alert(1)"><a href="https://example.invalid">Allowed</a>';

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
		requestProvider: vi.fn<AiRoutingIntents["requestProvider"]>().mockResolvedValue("done"),
	};
}

function props(overrides: Partial<AiRoutingScreenProps> = {}): AiRoutingScreenProps {
	return {
		providers: [LOCAL, CLOUD],
		accounts: [{ account: account("email"), allowed: [] }],
		intents: intents(),
		...overrides,
	};
}

const allowed: AiRoutingScreenProps["accounts"] = [{ account: account("email"), allowed: [SINCE] }];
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
			{ account: account("email"), allowed: [] },
			{ account: account("chat"), allowed: [] },
		];
		render(<AiRoutingScreen {...props({ accounts })} />);
		for (const name of [MAIL, CHAT]) {
			expect(section(name).textContent).toContain("may go to: this computer only");
			expect(state(LOCAL, name)).toMatch(/^Allowed by default/);
			expect(state(CLOUD, name)).toBe("Not allowed");
		}
		expect(within(row(LOCAL)).queryByRole("button")).toBeNull();
	});

	it("names each provider the owner allowed for that account only, and since when", () => {
		const accounts = [...allowed, { account: account("chat"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(section(MAIL).textContent).toContain("this computer, DYTEST cloud on the internet");
		expect(state(CLOUD)).toBe(`Allowed since ${TIME.text}`);
		expect(row(CLOUD).querySelector("time")?.dateTime).toBe(TIME.dateTime);
		expect(state(LOCAL)).toMatch(/^Allowed by default/);
		expect(section(CHAT).textContent).toContain("this computer only");
		expect(state(CLOUD, CHAT)).toBe("Not allowed");
	});

	it.each<[NonNullable<RoutingPermission["lapsed"]>, Partial<RoutingProvider>, string]>([
		[
			"provider",
			{ endpoint: "https://other.example.invalid/" },
			`its name, address or settings have changed since. ${AGAIN}`,
		],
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
			const accounts = [{ account: account("email"), allowed: [{ ...SINCE, lapsed }] }];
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
		[null, "somewhere the hub couldn't check"],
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
		const accounts = [first, second].map((entry) => ({ account: entry, allowed: [] }));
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
		[
			"has an address the hub couldn't check",
			{ destination: null },
			", because the hub couldn't check its address",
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
			{ mode: "none", destination: "local-network" },
			", because a provider without an API key works only on this computer",
		],
		[
			"has no key and is on the internet",
			{ mode: "none" },
			", because a provider without an API key works only on this computer",
		],
		[
			"has a key and is on the local network",
			{ destination: "local-network", endpoint: "https://192.168.0.2/v1/messages" },
			", because the hub can't use your local network yet",
		],
		[
			"has a key and is on this computer",
			{ destination: "local", endpoint: "https://127.0.0.1/v1/messages" },
			", because a provider with an API key works only on the internet",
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
		const provider: RoutingProvider = { ...CLOUD, destination: null };
		render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made, providers: [provider] })} />,
		);
		expect(section(MAIL).textContent).toContain("this computer, DYTEST cloud");
		expect(state(provider)).toMatch(/^Allowed since .*, but the hub sends it nothing now, because/);
		await press(STOP);
		expect(made.withdrawPermission).toHaveBeenCalledOnce();
	});

	it("doesn't claim this computer only when a permission names an unlisted provider", () => {
		render(<AiRoutingScreen {...props({ accounts: allowed, providers: [LOCAL] })} />);
		expect(section(MAIL).textContent).toContain("this computer, a provider this page can't show");
	});

	it("offers no permission for an account that isn't active", () => {
		const accounts = [{ account: account("email", "paused"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(within(row(CLOUD)).queryByRole("button")).toBeNull();
		expect(section(MAIL).textContent).toContain(
			"Until it is, no provider gets its content and you can't allow one. " +
				"What you allowed before doesn't come back by itself: you have to allow it again.",
		);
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
		const accounts = [{ account: account("chat"), allowed: [] }];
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

	it("keeps the acknowledgement with its account and provider when the lists change order", async () => {
		const made = intents();
		const mail = { account: account("email"), allowed: [] };
		const chat = { account: account("chat"), allowed: [] };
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
		const unchecked = { ...CLOUD, destination: null };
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
	it.each<[string, Partial<RoutingProvider>, string]>([
		[
			"may train now",
			{ training: "may-train" },
			"Not allowed, because it may train on your content",
		],
		[
			"is on this computer now",
			{ mode: "none", destination: "local" },
			"Allowed by default, because it runs on this computer",
		],
	])(
		"withdraws a permission that can count again for a provider that %s",
		async (_case, facts, text) => {
			const made = intents();
			const lapsed = [
				{ account: account("email"), allowed: [{ ...SINCE, lapsed: "provider" }] },
			] as const;
			const provider = { ...CLOUD, ...facts };
			render(
				<AiRoutingScreen {...props({ accounts: lapsed, intents: made, providers: [provider] })} />,
			);
			expect(state(provider)).toBe(`${text}. You allowed it on ${TIME.text}. ${AGAIN}`);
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
			{ account: account("email"), allowed: [{ ...SINCE, lapsed: "provider" }] },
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
			<AiRoutingScreen {...props({ accounts: [{ account: paused, allowed: [SINCE] }] })} />,
		);
		button(STOP).focus();
		await press(STOP);
		rerender(<AiRoutingScreen {...props({ accounts: [{ account: paused, allowed: [] }] })} />);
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
		const newer = [{ account: account("email"), allowed: [{ ...SINCE, since: 1 }] }];
		rerender(<AiRoutingScreen {...props({ accounts: newer, intents: made })} />);
		expect(state(CLOUD)).toMatch(/^Allowed since /);
		await press(STOP);
		await act(async () => fail(new Error("DYTEST late")));
		expect(state(CLOUD)).toBe("Withdrawing the permission");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(made.withdrawPermission).toHaveBeenCalledTimes(2);
	});
});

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
		{ label: "Messages API", plugin: "ai-messages-api", mode: "api-key" },
		{ label: "Responses API", plugin: "ai-responses-api", mode: "api-key" },
		{ label: "Chat Completions API", plugin: "ai-chat-completions", mode: "none" },
	])(
		"hands only the plugin and mode of $label to the approval window, and has no field for a key",
		async ({ label, plugin, mode }) => {
			const made = intents();
			render(<AiRoutingScreen {...props({ intents: made })} />);
			await press(`Add a provider: ${label}`);
			const panel = screen.getByRole("dialog");
			expect(panel.textContent).toContain(
				"Nothing is added until you finish in the approval window.",
			);
			const keyed = "You enter your API key with the hub's command line tool, never on this page.";
			const keyless = "needs no API key and works only on this computer";
			expect(panel.textContent).toContain(mode === "none" ? keyless : keyed);
			expect(panel.textContent).not.toContain(mode === "none" ? keyed : keyless);
			expect(panel.textContent?.includes("until you also allow it for an account")).toBe(
				mode !== "none",
			);
			expect(section("AI providers").textContent).toContain(
				"You replace the key with the hub's command line tool, never on this page.",
			);
			expect(document.querySelectorAll("input, textarea, select")).toHaveLength(0);
			await press(CONTINUE);
			expect(made.requestProvider).toHaveBeenCalledExactlyOnceWith({ plugin, mode });
			expect(calls(made)).toBe(1);
			expect(panel.textContent).toContain("The approval window was opened.");
		},
	);

	it("keeps each choice's request to itself, also while its panel is closed", async () => {
		const made = intents();
		let fail = (_error: Error): void => {};
		made.requestProvider.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		await press(CONTINUE);
		await press("Close");
		await press("Add a provider: Messages API");
		await press(CONTINUE);
		expect(made.requestProvider).toHaveBeenCalledOnce();
		await press("Add a provider: Responses API");
		expect(screen.getByRole("dialog").textContent).not.toContain("Opening the approval window");
		await press(CONTINUE);
		expect(made.requestProvider).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole("alert")).toBeNull();
		await act(async () => fail(new Error("DYTEST late")));
		expect(screen.getByRole("dialog").contains(screen.getByRole("alert"))).toBe(false);
	});

	it("doesn't show an old success when the owner asks for a provider again", async () => {
		const made = intents();
		let answer = (_answer: RoutingAnswer): void => {};
		made.requestProvider.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		await press(CONTINUE);
		await press("Close");
		await act(async () => answer("done"));
		await press("Add a provider: Messages API");
		expect(screen.getByRole("dialog").textContent).not.toContain("The approval window was opened.");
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
		const accounts = [...allowed, { account: account("chat"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts, providers: [provider] })} />);
		for (const name of [MAIL, CHAT])
			await act(async () => {
				fireEvent.click(within(row(provider, name)).getByRole("button"));
			});
		expect(section("AI providers").textContent).toContain(`${MARKUP}, on the internet, at `);
		expect(screen.getByRole("dialog").textContent).toContain(`Allow ${MARKUP} to get content`);
		expect(document.querySelectorAll("img, a, script, iframe")).toHaveLength(0);
		expect(state(provider)).toMatch(/^Allowed since /);
	});
});

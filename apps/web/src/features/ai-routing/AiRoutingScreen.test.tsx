import { Account } from "@draftyak/protocol/entities/account";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AiRoutingIntents,
	AiRoutingScreen,
	type AiRoutingScreenProps,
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
const SINCE = { providerId: CLOUD.id, since: 0 };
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
			: { teamId: null, selfUserId: "U1" }),
	});
}

function intents() {
	return {
		requestPermission: vi.fn<AiRoutingIntents["requestPermission"]>().mockResolvedValue(undefined),
		withdrawPermission: vi
			.fn<AiRoutingIntents["withdrawPermission"]>()
			.mockResolvedValue(undefined),
		requestProvider: vi.fn<AiRoutingIntents["requestProvider"]>().mockResolvedValue(undefined),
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
const row = (provider: RoutingProvider, name = "dytest-mail (Gmail)"): HTMLElement => {
	const found = within(section(name))
		.getAllByRole("listitem")
		.find((item) => item.querySelector("bdi")?.textContent === provider.name);
	if (found === undefined) throw new Error("DYTEST row not found");
	return found;
};
const state = (provider: RoutingProvider, name?: string): string | null =>
	within(row(provider, name)).getAllByRole("status")[0]?.textContent ?? null;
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
		for (const name of ["dytest-mail (Gmail)", "dytest-chat (Slack)"]) {
			expect(section(name).textContent).toContain("may go to: this computer only");
			expect(state(LOCAL, name)).toMatch(/^Allowed by default/);
			expect(state(CLOUD, name)).toBe("Not allowed");
		}
		expect(within(row(LOCAL)).queryByRole("button")).toBeNull();
	});

	it("names each provider the owner allowed for that account only, and since when", () => {
		const accounts = [...allowed, { account: account("chat"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(section("dytest-mail (Gmail)").textContent).toContain(
			"this computer, DYTEST cloud on the internet",
		);
		expect(state(CLOUD)).toBe("Allowed since 1970-01-01T00:00:00.000Z");
		expect(state(LOCAL)).toMatch(/^Allowed by default/);
		expect(section("dytest-chat (Slack)").textContent).toContain("this computer only");
		expect(state(CLOUD, "dytest-chat (Slack)")).toBe("Not allowed");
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
		expect(section("dytest-mail (Gmail)").textContent).toContain(
			"this computer, DYTEST local on the internet",
		);
	});

	it("stops calling a provider local once the hub says its address is public", () => {
		const { rerender } = render(<AiRoutingScreen {...props()} />);
		const moved: RoutingProvider = { ...LOCAL, endpoint: CLOUD.endpoint, destination: "cloud" };
		rerender(<AiRoutingScreen {...props({ providers: [moved] })} />);
		expect(row(moved).textContent).toContain("DYTEST desk, on the internet");
		expect(state(moved)).toBe("Not allowed");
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
		expect(section("dytest-mail (Gmail)").textContent).toContain("this computer, DYTEST cloud");
		expect(state(provider)).toMatch(/^Allowed since .*, but the hub sends it nothing now, because/);
		await press(STOP);
		expect(made.withdrawPermission).toHaveBeenCalledOnce();
	});

	it("doesn't claim this computer only when a permission names an unlisted provider", () => {
		render(<AiRoutingScreen {...props({ accounts: allowed, providers: [LOCAL] })} />);
		expect(section("dytest-mail (Gmail)").textContent).toContain(
			"this computer, a provider this page can't show",
		);
	});

	it("offers no permission for an account that isn't active", () => {
		const accounts = [{ account: account("email", "paused"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts })} />);
		expect(within(row(CLOUD)).queryByRole("button")).toBeNull();
		expect(section("dytest-mail (Gmail)").textContent).toContain(
			"Until it is, no provider gets its content and you can't allow one.",
		);
	});
});

describe("allowing a provider", () => {
	it("discloses who gets what, and shows the notice, before the approval window can open", async () => {
		render(<AiRoutingScreen {...props()} />);
		await press(ALLOW);
		expect(button(ALLOW).getAttribute("aria-expanded")).toBe("true");
		const panel = screen.getByRole("dialog", {
			name: "Allow DYTEST cloud to get content from dytest-mail",
		});
		expect(panel.textContent).toContain("messages of that conversation with their subjects");
		expect(panel.textContent).toContain(`DYTEST cloud, on the internet, at ${CLOUD.endpoint}`);
		expect(panel.textContent).toContain("This page can't approve anything.");
		expect(panel.textContent).not.toContain("isn't encrypted");
		expect(
			within(panel).getByRole("checkbox", { name: /^I turned off model training at DYTEST cloud/ }),
		).toBeTruthy();
		const steps = panel.querySelectorAll("dl, [type=checkbox], [role=note], [type=submit]");
		expect([...steps].map(({ tagName }) => tagName)).toEqual(["DL", "INPUT", "ASIDE", "BUTTON"]);
	});

	it("says what Slack sends, and needs the owner's word for a local address without encryption", async () => {
		const made = intents();
		const provider: RoutingProvider = {
			...CLOUD,
			destination: "local-network",
			endpoint: "http://192.168.0.2:11434/api/chat",
		};
		const accounts = [{ account: account("chat"), allowed: [] }];
		render(<AiRoutingScreen {...props({ accounts, intents: made, providers: [provider] })} />);
		await press("Allow DYTEST cloud for dytest-chat");
		const { textContent } = screen.getByRole("dialog");
		expect(textContent).toContain("messages of that thread with their channel, authors and times");
		expect(textContent).toContain("DYTEST cloud, on your local network, at http://192.168.0.2");
		fireEvent.click(screen.getByRole("checkbox", { name: /^I turned off model training/ }));
		await press(CONTINUE);
		expect(calls(made)).toBe(0);
		fireEvent.click(
			screen.getByRole("checkbox", {
				name: /^I manage this network. The connection isn't encrypted/,
			}),
		);
		await press(CONTINUE);
		expect(made.requestPermission).toHaveBeenCalledExactlyOnceWith(id(2), CLOUD.id);
	});

	it("asks the approval window once, and only after the training acknowledgement", async () => {
		const made = intents();
		let opened = (): void => {};
		made.requestPermission.mockReturnValue(new Promise((resolve) => (opened = resolve)));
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
		await act(async () => opened());
		expect(screen.getByRole("dialog").textContent).toContain(
			"The approval window is open. Nothing changes until you confirm there.",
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
		rerender(<AiRoutingScreen {...props({ providers: [{ ...CLOUD, training: "may-train" }] })} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		rerender(<AiRoutingScreen {...props()} />);
		expect(screen.queryByRole("dialog")).toBeNull();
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

	it("lets the owner try again when the approval window may not have opened", async () => {
		const made = intents();
		made.requestPermission.mockRejectedValueOnce(new Error("DYTEST raw detail"));
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press(ALLOW);
		fireEvent.click(screen.getByRole("checkbox"));
		await press(CONTINUE);
		expect(screen.getByRole("alert").textContent).toBe(
			"The approval window may not be open. If you don't see it, try again.",
		);
		expect(document.body.textContent).not.toContain("DYTEST raw detail");
		await press(CONTINUE);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(made.requestPermission).toHaveBeenCalledTimes(2);
	});
});

describe("stopping", () => {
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

	it("says that content may still go there when it fails, until the permission is gone", async () => {
		const made = intents();
		made.withdrawPermission.mockRejectedValue(new Error("DYTEST raw detail"));
		const { rerender } = render(
			<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />,
		);
		await press(STOP);
		expect(screen.getByRole("alert").textContent).toContain(
			"DYTEST cloud may still get content from dytest-mail",
		);
		expect(document.body.textContent).not.toContain("DYTEST raw detail");
		rerender(<AiRoutingScreen {...props({ intents: made })} />);
		rerender(<AiRoutingScreen {...props({ accounts: allowed, intents: made })} />);
		expect(screen.queryByRole("alert")).toBeNull();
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

	it("hands only the plugin and mode to the approval window and has no field for a key", async () => {
		const made = intents();
		render(<AiRoutingScreen {...props({ intents: made })} />);
		await press("Add a provider: Messages API");
		const panel = screen.getByRole("dialog");
		expect(panel.textContent).toContain(
			"Nothing is added until you finish in the approval window.",
		);
		expect(panel.textContent).toContain(
			"You enter your API key with the hub's command line tool, never on this page.",
		);
		expect(section("AI providers").textContent).toContain(
			"You replace the key with the hub's command line tool, never on this page.",
		);
		expect(document.querySelectorAll("input, textarea, select")).toHaveLength(0);
		await press(CONTINUE);
		expect(made.requestProvider).toHaveBeenCalledExactlyOnceWith({
			plugin: "ai-messages-api",
			mode: "api-key",
		});
		expect(calls(made)).toBe(1);
		expect(panel.textContent).toContain("The approval window is open.");
		await press("Add a provider: Responses API");
		expect(screen.getByRole("dialog").textContent).not.toContain("The approval window is open.");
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
		for (const name of ["dytest-mail (Gmail)", "dytest-chat (Slack)"])
			await act(async () => {
				fireEvent.click(within(row(provider, name)).getByRole("button"));
			});
		expect(section("AI providers").textContent).toContain(`${MARKUP}, on the internet, at `);
		expect(screen.getByRole("dialog").textContent).toContain(`Allow ${MARKUP} to get content`);
		expect(document.querySelectorAll("img, a, script, iframe")).toHaveLength(0);
		expect(state(provider)).toMatch(/^Allowed since /);
	});
});

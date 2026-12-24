import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AiDraftingScreen,
	type AiDraftingScreenProps,
	type DraftAttempt,
	type DraftProvider,
} from "./ai-drafting/AiDraftingScreen.tsx";
import type { BillingSlotProps, DraftFailureProps } from "./ai-drafting/billing-slots.tsx";
import { type AiModeSlots, addAiMode } from "./ai-modes.ts";
import { AiRoutingScreen, type RoutingProvider } from "./ai-routing/AiRoutingScreen.tsx";
import { openAddProvider } from "./ai-routing/add-provider.ts";
import type { ProviderSlotProps } from "./ai-routing/provider-slots.tsx";

const id = (value: number): string => String(value).padStart(26, "0");
const MODE = "dytest-mode";
const PLUGIN: DraftProvider = { id: id(11), name: "DYTEST one", model: "dytest-1", mode: MODE };
const OTHER: DraftProvider = { ...PLUGIN, id: id(12), name: "DYTEST two", mode: "api-key" };

function slots(mode = MODE) {
	return {
		provider: { mode, component: vi.fn((_: ProviderSlotProps) => "DYTEST provider part") },
		billing: {
			mode,
			label: "DYTEST billing",
			component: vi.fn((_: BillingSlotProps) => "DYTEST billing part"),
			failure: vi.fn((_: DraftFailureProps) => "DYTEST failure part"),
		},
	} satisfies AiModeSlots;
}

function routing(mode: string) {
	const provider: RoutingProvider = {
		id: PLUGIN.id,
		name: PLUGIN.name,
		mode,
		endpoint: "https://models.example.invalid/v1",
		destination: "cloud",
		training: "no-train",
	};
	const refuse = async () => "refused" as const;
	return (
		<AiRoutingScreen
			providers={[provider]}
			accounts={[]}
			intents={{ requestPermission: refuse, withdrawPermission: refuse, requestProvider: refuse }}
		/>
	);
}

function drafting(attempt: Pick<DraftAttempt, "provider" | "result"> | null) {
	const thread = {
		conversation: {
			channel: "email",
			id: id(21),
			accountId: id(1),
			workspaceId: null,
			assigneeUserId: null,
			archived: false,
			read: false,
			lastMessageAt: 0,
			threadId: "DYTEST-thread",
			subject: { untrusted: true, text: "DYTEST subject" },
			labelIds: [],
		},
		lastAttempt: attempt && { id: id(41), startedBy: "owner", ...attempt },
		automaticRefusal: null,
	} as AiDraftingScreenProps["thread"];
	const refuse = async (): Promise<void> => {};
	const intents: AiDraftingScreenProps["intents"] = {
		requestDraft: refuse,
		openSuggestion: () => {},
		saveStyleNotes: refuse,
		requestAutomaticDrafting: refuse,
		stopAutomaticDrafting: refuse,
	};
	return (
		<AiDraftingScreen
			thread={thread}
			providers={[PLUGIN, OTHER]}
			accounts={[]}
			styleNotes=""
			intents={intents}
		/>
	);
}
const text = (): string => document.body.textContent ?? "";

const releases: (() => void)[] = [];
const add = (added: AiModeSlots): void => void releases.push(addAiMode(added));
afterEach(() => {
	for (const release of releases.splice(0)) release();
	cleanup();
});

describe("a billing mode that a package adds", () => {
	it("shows its part on the routing screen, with the instance id only", () => {
		const added = slots();
		add(added);
		render(routing(MODE));
		expect(text()).toContain("DYTEST provider part");
		expect(added.provider.component.mock.calls[0]?.[0]).toStrictEqual({ instanceId: PLUGIN.id });
	});

	it("shows its name and part on the drafting screen once its provider is chosen", async () => {
		const added = slots();
		add(added);
		render(drafting(null));
		expect(text()).not.toContain("DYTEST billing part");
		screen.getByRole("radio", { name: /^DYTEST one, .* billing mode DYTEST billing$/ }).click();
		await vi.waitFor(() => expect(text()).toContain("DYTEST billing part"));
		expect(added.billing.component.mock.calls[0]?.[0]).toStrictEqual({ instanceId: PLUGIN.id });
	});

	it("shows what to do about its own failed draft, with the code, and about no other", () => {
		const added = slots();
		add(added);
		const failed = { status: "failed", reason: "QUOTA_EXCEEDED", providerText: null } as const;
		const view = render(drafting({ provider: PLUGIN, result: failed }));
		expect(text()).toContain("DYTEST failure part");
		expect(added.billing.failure.mock.calls[0]?.[0]).toStrictEqual({
			instanceId: PLUGIN.id,
			reason: "QUOTA_EXCEEDED",
		});
		view.rerender(drafting({ provider: OTHER, result: failed }));
		expect(text()).not.toContain("DYTEST failure part");
		view.rerender(drafting({ provider: PLUGIN, result: { status: "drafting" } }));
		expect(text()).not.toContain("DYTEST failure part");
	});

	it("is refused for a mode that has a slot, or when its entries name two modes", () => {
		add(slots());
		const mixed = { ...slots("dytest-a"), billing: slots("dytest-b").billing };
		for (const refused of [slots("api-key"), slots(), mixed])
			expect(() => addAiMode(refused)).toThrow(TypeError);
		render(routing("api-key"));
		expect(text()).toContain("It uses your own API key");
	});

	it("may bring a plugin, which the add-provider flow then takes with that mode only", async () => {
		const plugin = { id: "dytest-ai", label: "DYTEST plan", profiles: [] };
		const request = { plugin: plugin.id, mode: MODE };
		const name = "Add a provider: DYTEST plan";
		render(routing(MODE));
		expect(screen.queryByRole("button", { name })).toBeNull();
		let release = (): void => {};
		act(() => {
			release = addAiMode({ ...slots(), plugin });
		});
		screen.getByRole("button", { name });
		expect(() => addAiMode({ ...slots("dytest-other"), plugin })).toThrow(TypeError);
		expect(openAddProvider({ ...request, mode: "api-key" })).toBe(false);
		await act(async () => void expect(openAddProvider(request)).toBe(true));
		const dialog = screen.getByRole("dialog", { name });
		expect(dialog.textContent).toContain("This kind of provider needs no API key.");
		expect(dialog.textContent).toContain("gets nothing until you also allow it for an account");
		act(() => release());
		expect(openAddProvider(request)).toBe(false);
	});

	it("is gone once released, and can come back", () => {
		const added = slots();
		const release = addAiMode(added);
		add(slots("dytest-other"));
		release();
		release();
		render(routing(MODE));
		expect(text()).not.toContain("DYTEST provider part");
		cleanup();
		render(routing("dytest-other"));
		expect(text()).toContain("DYTEST provider part");
		cleanup();
		add(added);
		render(routing(MODE));
		expect(text()).toContain("DYTEST provider part");
	});
});

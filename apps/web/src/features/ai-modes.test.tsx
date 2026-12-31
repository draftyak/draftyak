import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVERYTHING, hostedProvider, REFUSING } from "../../test/ai-routing-fixture.ts";
import {
	AiDraftingScreen,
	type DraftingAccount,
	type DraftProvider,
} from "./ai-drafting/AiDraftingScreen.tsx";
import type { BillingSlotProps, DraftFailureProps } from "./ai-drafting/billing-slots.tsx";
import { DraftFailureHelp } from "./ai-mode-parts.tsx";
import type { AiModePlugin } from "./ai-mode-store.ts";
import { type AiModeSlots, addAiMode } from "./ai-modes.ts";
import { AiRoutingScreen } from "./ai-routing/AiRoutingScreen.tsx";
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

const routing = (mode: string) => (
	<AiRoutingScreen
		providers={[hostedProvider(PLUGIN.id, mode)]}
		removed={[]}
		accounts={[]}
		can={EVERYTHING}
		intents={REFUSING}
	/>
);

const nothing = async (): Promise<void> => {};
function drafting(providerId: string) {
	const account = { id: id(1), alias: "dytest-mail", channel: "email", mode: "full" };
	return (
		<AiDraftingScreen
			providers={[PLUGIN, OTHER]}
			accounts={[{ account: account as DraftingAccount["account"], providerId, automatic: "off" }]}
			styleNotes={{ text: "", version: 1 }}
			intents={{
				saveStyleNotes: async () => 1,
				requestAutomaticDrafting: nothing,
				stopAutomaticDrafting: nothing,
			}}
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

	it("shows its name and part on the drafting screen for an account that uses its provider", () => {
		const added = slots();
		add(added);
		const view = render(drafting(OTHER.id));
		expect(text()).not.toContain("DYTEST billing part");
		view.rerender(drafting(PLUGIN.id));
		expect(text()).toContain("DYTEST one, model dytest-1, billing mode DYTEST billing");
		expect(text()).toContain("DYTEST billing part");
		expect(added.billing.component.mock.calls[0]?.[0]).toStrictEqual({ instanceId: PLUGIN.id });
	});

	it("shows what to do about a failed draft of its own plugin, with the code, and of no other", () => {
		const added = slots();
		add({ ...added, plugin: { id: "dytest-ai", label: "DYTEST plan", profiles: [] } });
		const failed = { instanceId: PLUGIN.id, reason: "QUOTA_EXCEEDED" };
		const view = render(<DraftFailureHelp pluginId="dytest-ai" {...failed} />);
		expect(text()).toContain("DYTEST failure part");
		expect(added.billing.failure.mock.calls[0]?.[0]).toStrictEqual(failed);
		for (const other of ["ai-messages-api", "dytest-other"]) {
			view.rerender(<DraftFailureHelp pluginId={other} {...failed} />);
			expect(text()).toBe("");
		}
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
		const plugin: AiModePlugin = {
			id: "dytest-ai",
			label: "DYTEST plan",
			profiles: ["responses-plan-v1"],
		};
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
		expect(dialog.textContent).not.toContain("works only on this computer");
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

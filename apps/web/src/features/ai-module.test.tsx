import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiDraftingScreen, type AiDraftingScreenProps } from "./ai-drafting/AiDraftingScreen.tsx";
import type { AiModeSlots } from "./ai-modes.ts";
import { type AiModuleHost, type AiModuleLoader, startAiModule } from "./ai-module.ts";
import { AiRoutingScreen, type RoutingProvider } from "./ai-routing/AiRoutingScreen.tsx";

const id = (value: number): string => String(value).padStart(26, "0");
const MODE = "dytest-mode";
const AGAIN = "Close DraftYak and open it again.";
const MISSING = [
	`DraftYak couldn't load this provider's settings, so you can't see or change them here. ${AGAIN}`,
	`DraftYak couldn't load who pays for drafts with this provider. ${AGAIN}`,
	`DraftYak couldn't load what you can do about this. ${AGAIN}`,
];
const LOADING = [
	"Loading this provider's settings",
	"Loading who pays for these drafts",
	"Loading what you can do about this",
];
const PARTS = ["DYTEST provider part 1", "DYTEST billing part", "DYTEST failure part"];

const host: AiModuleHost = {
	readState: async () => null,
	approvals: null,
	openLink: null,
	openAddProvider: () => false,
};

function slots(mode = MODE): AiModeSlots {
	let mounts = 0;
	return {
		provider: {
			mode,
			component: function Part() {
				const [mount] = useState(() => ++mounts);
				return `DYTEST provider part ${mount}`;
			},
		},
		billing: {
			mode,
			label: "DYTEST billing",
			component: () => "DYTEST billing part",
			failure: () => "DYTEST failure part",
		},
	};
}

const none = async (): Promise<void> => {};
const refuse = async () => "refused" as const;
function screens(mode = MODE) {
	const provider: RoutingProvider = {
		id: id(11),
		name: "DYTEST one",
		mode,
		endpoint: "https://models.example.invalid/v1",
		destination: "cloud",
		training: "no-train",
	};
	const drafts = { id: id(11), name: "DYTEST one", model: "dytest-1", mode };
	const result = { status: "failed", reason: "UNSUPPORTED", providerText: null } as const;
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
		lastAttempt: { id: id(41), startedBy: "owner", provider: drafts, result },
		automaticRefusal: null,
	} as AiDraftingScreenProps["thread"];
	const routed = [{ account: { id: id(1) }, providerId: drafts.id, automatic: false }];
	return (
		<>
			<AiRoutingScreen
				providers={[provider]}
				accounts={[]}
				intents={{ requestPermission: refuse, withdrawPermission: refuse, requestProvider: refuse }}
			/>
			<AiDraftingScreen
				thread={thread}
				providers={[drafts]}
				accounts={routed as unknown as AiDraftingScreenProps["accounts"]}
				styleNotes=""
				intents={{
					requestDraft: none,
					openSuggestion: () => {},
					saveStyleNotes: none,
					requestAutomaticDrafting: none,
					stopAutomaticDrafting: none,
				}}
			/>
		</>
	);
}

const text = (): string => document.body.textContent ?? "";
const shown = (texts: readonly string[]): readonly string[] =>
	texts.filter((part) => text().includes(part));
const stops: (() => void)[] = [];
function start(load: AiModuleLoader): () => void {
	const stop = startAiModule(load, host);
	stops.push(stop);
	return () => act(stop);
}
/** A module that is there when the test says so. */
function late(made: () => AiModeSlots = slots) {
	const loaded = Promise.withResolvers<Awaited<ReturnType<AiModuleLoader>>>();
	const adapter = vi.fn((_: AiModuleHost) => made());
	return {
		load: vi.fn(() => loaded.promise),
		adapter,
		arrive: () => act(async () => loaded.resolve({ default: adapter })),
	};
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
	act(() => {
		for (const stop of stops.splice(0)) stop();
	});
	cleanup();
	vi.unstubAllGlobals();
});

describe("the app's optional module", () => {
	it("loads once, gets what the app lends it, and shows its parts on both AI screens", async () => {
		const module = late();
		start(module.load);
		expect(module.load).toHaveBeenCalledExactlyOnceWith();
		await module.arrive();
		expect(module.adapter).toHaveBeenCalledExactlyOnceWith(host);
		render(screens());
		expect(shown(PARTS)).toEqual(PARTS);
		expect(text()).toContain("billing mode DYTEST billing");
	});

	it("shows its parts on screens that were open before it was there", async () => {
		const module = late();
		start(module.load);
		const view = render(screens());
		expect(shown([...LOADING, ...PARTS])).toEqual(LOADING);
		await module.arrive();
		expect(shown([...LOADING, ...PARTS])).toEqual(PARTS);
		expect(text()).toContain("billing mode DYTEST billing");
		// The screen's next props find the same part, with what the owner did in it.
		view.rerender(screens());
		expect(shown(PARTS)).toEqual(PARTS);
	});

	const canary = new Error("DYTEST-CANARY");
	it.each<[string, () => unknown]>([
		["can't be fetched", () => Promise.reject(canary)],
		[
			"throws at once",
			() => {
				throw canary;
			},
		],
		["has no entry", async () => ({})],
		[
			"fails while it makes its parts",
			async () => ({
				default: () => {
					throw canary;
				},
			}),
		],
		["wants a mode of the app's own", async () => ({ default: () => slots("api-key") })],
	])("leaves the app without its parts and says so there when it %s", async (_, load) => {
		await act(async () => {
			start(load as AiModuleLoader);
		});
		render(screens());
		expect(shown([...MISSING, ...LOADING, ...PARTS])).toEqual(MISSING);
		expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual(
			expect.arrayContaining(MISSING),
		);
		expect(text()).toContain("billing mode unknown");
		expect(text()).not.toMatch(/CANARY|dytest-mode/);
		cleanup();
		render(screens("api-key"));
		expect(shown(MISSING)).toEqual([]);
		expect(text()).toContain("It uses your own API key");
	});

	it("says nothing for a mode that needs no part, or that it doesn't bring", async () => {
		const module = late();
		start(module.load);
		render(screens("none"));
		expect(shown(LOADING)).toEqual([]);
		cleanup();
		await module.arrive();
		render(screens("dytest-other"));
		expect(shown([...LOADING, ...MISSING, ...PARTS])).toEqual([]);
		expect(text()).toContain("billing mode dytest-other");
	});

	it("is left out if the app ends before it is there", async () => {
		const module = late();
		start(module.load)();
		await module.arrive();
		expect(module.adapter).not.toHaveBeenCalled();
		render(screens());
		expect(shown([...LOADING, ...MISSING, ...PARTS])).toEqual([]);
	});

	it("isn't loaded a second time beside itself, and is again once it has ended", async () => {
		const [first, second] = [late(), late()];
		const stop = start(first.load);
		start(second.load)();
		await first.arrive();
		expect(second.load).not.toHaveBeenCalled();
		render(screens());
		expect(shown(PARTS)).toEqual(PARTS);
		stop();
		stop();
		expect(shown(PARTS)).toEqual([]);
		start(second.load);
		await second.arrive();
		expect(shown(PARTS)).toEqual(PARTS);
	});
});

import {
	AiRoutingScreen,
	addAiMode,
	type DesktopReviewResult,
	openAddProvider,
} from "@draftyak/web";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import { PLAN_MODE, planSlots } from "../src/index.ts";
import {
	ACCOUNT,
	API_KEY,
	button,
	buttons,
	CONTINUE,
	DISCONNECT,
	INSTANCE,
	off,
	pass,
	planHost,
	planState,
	press,
	show,
	TURN_ON,
	text,
} from "./support/plan.tsx";

const CONNECT = ["ai.credential-connect", [INSTANCE]] as const;
const REMOVE = "Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.";
const APP_ONLY = "You can do this only in the DraftYak desktop app.";
const OPEN = "The approval window is open. Nothing changes until you confirm there.";
const RECHECK_MS = 2_000;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const NEEDS_SIGN_IN = [
	["none", "Not signed in with ChatGPT.", [CONTINUE]],
	["signed-out", "Signed out of ChatGPT.", [CONTINUE]],
	[
		"reauth-required",
		"The sign-in with ChatGPT ended. Sign in again to use your plan.",
		[CONTINUE, DISCONNECT],
	],
] as const;
const PLAN_OFF = [
	["declined", "The sign-in with ChatGPT was declined, so DraftYak can't use your plan."],
	["signed-in", "Signed in with ChatGPT. ChatGPT plan usage is off."],
] as const;

describe("the plan's part of the routing screen", () => {
	it.each(NEEDS_SIGN_IN)("offers the sign-in when the state is %s", async (signIn, line, shown) => {
		const { host, adminOpen, openAddProvider: addProvider } = planHost(off(signIn));
		await show("provider", host);
		expect(screen.getByText(line).getAttribute("role")).toBe("status");
		expect(buttons()).toEqual(shown);
		await press(CONTINUE);
		expect(adminOpen.mock.calls).toEqual([CONNECT]);
		expect(addProvider).not.toHaveBeenCalled();
	});

	it("shows a signed-in instance with its account, and no sign-in", async () => {
		await show("provider", planHost(planState()).host);
		screen.getByText("Signed in with ChatGPT. ChatGPT plan usage is on.");
		expect(screen.getByText(ACCOUNT).tagName).toBe("BDI");
		expect(buttons()).toEqual([DISCONNECT]);
		expect(text()).toContain("Drafts count toward your ChatGPT plan's limits.");
	});

	it.each([
		...NEEDS_SIGN_IN.map(([signIn]) => [signIn, CONTINUE] as const),
		...PLAN_OFF.map(([signIn]) => [signIn, TURN_ON] as const),
	])("says where to sign in when this device can't (%s)", async (signIn, name) => {
		const { host, adminOpen } = planHost(off(signIn, { path: "hub-app" }));
		await show("provider", host);
		screen.getByText("Sign in from the DraftYak app on the hub's computer.");
		expect(buttons()).not.toContain(name);
		cleanup();

		await show("provider", planHost(off(signIn, { path: "cli" })).host);
		screen.getByText(`draftyak siwc-sign-in ${INSTANCE}`);
		screen.getByText(
			"ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:1455:127.0.0.1:1455 <user>@<hub>",
		);
		expect(buttons()).not.toContain(name);
		expect(adminOpen).not.toHaveBeenCalled();
	});

	it("signs in by a transfer from the same button", async () => {
		const { host, adminOpen } = planHost(off("none", { path: "transfer" }));
		await show("provider", host);
		await press(CONTINUE);
		expect(adminOpen.mock.calls).toEqual([CONNECT]);
	});

	it.each(PLAN_OFF)("offers plan usage or an API key when it is off (%s)", async (signIn, line) => {
		const { host, adminOpen, openAddProvider: addProvider } = planHost(off(signIn));
		await show("provider", host);
		screen.getByText(line);
		expect(buttons()).toEqual([TURN_ON, API_KEY, DISCONNECT]);

		await press(API_KEY);
		expect(addProvider.mock.calls).toEqual([[{ plugin: "ai-responses-api", mode: "api-key" }]]);
		expect(adminOpen).not.toHaveBeenCalled();

		await press(TURN_ON);
		expect(adminOpen.mock.calls).toEqual([CONNECT]);
		expect(addProvider).toHaveBeenCalledOnce();
	});

	it("reports a confirmed disconnect only once the hub says so", async () => {
		const { host, adminOpen, readState } = planHost(planState());
		await show("provider", host);
		await press(DISCONNECT);
		expect(adminOpen.mock.calls).toEqual([["ai.credential-disconnect", [INSTANCE]]]);
		screen.getByText(OPEN);
		await pass(RECHECK_MS);
		expect(text()).not.toContain("Disconnected");

		readState.mockResolvedValue(off("signed-out", { account: null }));
		await pass(RECHECK_MS);
		screen.getByText("Disconnected. OpenAI confirmed the revocation.");
		expect(text()).not.toContain(REMOVE);
		expect(buttons()).toEqual([CONTINUE]);
	});

	it("reports an unconfirmed disconnect with what is left to do", async () => {
		const { host, readState } = planHost(planState());
		await show("provider", host);
		await press(DISCONNECT);
		readState.mockResolvedValue(off("signed-out", { notice: { kind: "revoke-unconfirmed" } }));
		await pass(RECHECK_MS);
		screen.getByText("Disconnected on this computer, but OpenAI didn't confirm the revocation.");
		expect(text()).toContain(REMOVE);
		expect(text()).not.toContain("OpenAI confirmed");
	});

	it.each<[string, SiwcState["notice"], string, boolean]>([
		[
			"a revocation nobody confirmed",
			{ kind: "revoke-unconfirmed" },
			"OpenAI didn't confirm that DraftYak's access ended.",
			true,
		],
		[
			"an expired sign-in that may have finished",
			{ kind: "transfer-expired", signInMayHaveFinished: true },
			"The sign-in expired. It may have finished in ChatGPT.",
			true,
		],
		[
			"an expired sign-in",
			{ kind: "transfer-expired", signInMayHaveFinished: false },
			"The sign-in expired.",
			false,
		],
		[
			"a restore",
			{ kind: "restored" },
			"A backup holds no ChatGPT sign-in, so sign in again after the restore.",
			false,
		],
	])("tells the owner about %s", async (_, notice, line, remove) => {
		await show("provider", planHost(off("signed-out", { notice })).host);
		screen.getByText(remove ? `${line} ${REMOVE}` : line);
		expect(text().includes(REMOVE)).toBe(remove);
	});

	it.each([...NEEDS_SIGN_IN.map(([signIn]) => signIn), "declined", "signed-in"] as const)(
		"leaves every control inert where nothing can be approved (%s)",
		async (signIn) => {
			for (const [path, inBrowser, reason] of [
				["hub", true, APP_ONLY],
				[null, true, APP_ONLY],
				[null, false, "This device may not change the hub's settings."],
			] as const) {
				const { host, adminOpen, openAddProvider: addProvider } = planHost(off(signIn, { path }));
				await show("provider", inBrowser ? { ...host, approvals: null } : host);
				const controls = screen.getAllByRole("button");
				for (const each of controls) {
					expect(each.getAttribute("aria-disabled")).toBe("true");
					const id = each.getAttribute("aria-describedby") ?? "";
					expect(document.getElementById(id)?.textContent).toBe(reason);
					await act(async () => {
						fireEvent.click(each);
					});
				}
				expect(adminOpen).not.toHaveBeenCalled();
				expect(addProvider).not.toHaveBeenCalled();
				cleanup();
			}
		},
	);

	it("opens one approval at a time", async () => {
		const { host, adminOpen } = planHost(off("signed-in"));
		let finish: (result: DesktopReviewResult) => void = () => undefined;
		adminOpen.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
		await show("provider", host);
		await press(TURN_ON);
		screen.getByText("Opening the approval window");
		expect(button(DISCONNECT).getAttribute("aria-disabled")).toBe("true");
		await press(TURN_ON);
		await press(DISCONNECT);
		expect(adminOpen).toHaveBeenCalledOnce();
		await act(async () => finish("opened"));
		expect(button(DISCONNECT).getAttribute("aria-disabled")).toBe("false");
		screen.getByText(OPEN);
	});

	it.each<[DesktopReviewResult, string, number]>([
		["FORBIDDEN", "The hub doesn't let this device do this.", 2],
		[
			"STALE",
			"This changed after it was shown, so the approval window didn't open. Check it again.",
			2,
		],
		["UNAVAILABLE", "The approval window may not be open. If you don't see it, try again.", 1],
	])("says that no approval opened (%s)", async (result, line, reads) => {
		const { host, adminOpen, readState } = planHost(off("none"));
		adminOpen.mockResolvedValue(result);
		await show("provider", host);
		await press(CONTINUE);
		expect(screen.getByRole("alert").textContent).toBe(line);
		// A refused request may mean that the part shows something old.
		expect(readState).toHaveBeenCalledTimes(reads);
	});

	it("keeps an error's text off the page", async () => {
		const { host, adminOpen } = planHost(off("none"));
		adminOpen.mockRejectedValue(new Error("DYTEST-CANARY"));
		await show("provider", host);
		await press(CONTINUE);
		expect(screen.getByRole("alert").textContent).toContain("may not be open");
		expect(text()).not.toContain("DYTEST-CANARY");
	});

	it("stops asking the hub when the owner leaves the approval alone", async () => {
		const { host, readState } = planHost(off("none"));
		await show("provider", host);
		await press(CONTINUE);
		await pass(9 * 60_000);
		expect(text()).not.toContain(OPEN);
		const asked = readState.mock.calls.length;
		await pass(60_000);
		expect(readState).toHaveBeenCalledTimes(asked);
	});

	it("reads the state again when the window gets the focus", async () => {
		const { host, readState } = planHost(off("none"));
		await show("provider", host);
		readState.mockResolvedValue(planState());
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
		});
		screen.getByText("Signed in with ChatGPT. ChatGPT plan usage is on.");
	});

	it("lets no older answer replace a newer one", async () => {
		const { host, readState } = planHost(planState());
		let answerLate: (answer: unknown) => void = () => undefined;
		readState.mockImplementationOnce(() => new Promise((resolve) => (answerLate = resolve)));
		await show("provider", host);
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
		});
		await act(async () => answerLate(off("none")));
		screen.getByText("Signed in with ChatGPT. ChatGPT plan usage is on.");
	});

	it("gives the focus to the state when the button that had it goes away", async () => {
		const { host, readState } = planHost(off("none"));
		await show("provider", host);
		await press(CONTINUE);
		expect(document.activeElement).toBe(button(CONTINUE));
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		expect(document.activeElement?.textContent).toBe(
			"Signed in with ChatGPT. ChatGPT plan usage is on.",
		);
	});

	it.each([
		["a member more", { ...planState(), token: "DYTEST-CANARY" }],
		["an unknown state", { ...planState(), signIn: "DYTEST-CANARY" }],
		["nothing", null],
	])("shows no control for an answer with %s, and checks again", async (_, answer) => {
		const { host, readState } = planHost(answer);
		await show("provider", host);
		screen.getByText("DraftYak couldn't check the sign-in with ChatGPT.");
		expect(buttons()).toEqual(["Check again"]);
		expect(text()).not.toContain("DYTEST-CANARY");
		readState.mockResolvedValue(planState());
		await press("Check again");
		expect(buttons()).toEqual([DISCONNECT]);
	});

	it("never shows one instance's state for another", async () => {
		const { host, readState } = planHost(planState());
		const view = await show("provider", host);
		readState.mockImplementation(() => new Promise(() => undefined));
		await view.swap("00000000000000000000000012");
		screen.getByText("Checking the sign-in with ChatGPT");
		expect(text()).not.toContain(ACCOUNT);
		expect(readState.mock.lastCall?.[0]).toBe("00000000000000000000000012");
	});

	it("uses words only, without a logo", async () => {
		for (const state of [planState(), off("none"), off("declined")]) {
			const { container } = await show("provider", planHost(state).host);
			expect(container.querySelector("img, svg, picture, [style], [class]")).toBeNull();
			cleanup();
		}
	});

	it("shows on the routing screen, whose add-provider flow the API-key offer opens", async () => {
		const requestProvider = vi.fn().mockResolvedValue(undefined);
		const { host, adminOpen } = planHost(off("signed-in"), { openAddProvider });
		const remove = addAiMode(planSlots(host));
		try {
			await act(async () =>
				render(
					<AiRoutingScreen
						providers={[
							{
								id: INSTANCE,
								name: "DYTEST plan",
								mode: PLAN_MODE,
								endpoint: "https://api.example.invalid/v1/responses",
								destination: "cloud-consumer-plan",
								training: "may-train",
							},
						]}
						accounts={[]}
						intents={{
							requestPermission: vi.fn(),
							withdrawPermission: vi.fn(),
							requestProvider,
						}}
					/>,
				),
			);
			await press(API_KEY);
			screen.getByRole("heading", { name: "Add a provider: Responses API" });
			expect(requestProvider).not.toHaveBeenCalled();
			await press("Continue in the approval window");
			expect(requestProvider.mock.calls).toEqual([
				[{ plugin: "ai-responses-api", mode: "api-key" }],
			]);
			expect(adminOpen).not.toHaveBeenCalled();
		} finally {
			remove();
		}
	});
});

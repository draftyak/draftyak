import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AiRoutingScreen,
	addAiMode,
	type DesktopReviewResult,
	openAddProvider,
} from "../../../apps/web/src/index.ts";
import type { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import { PLAN_MODE, planSlots } from "../src/index.ts";
import {
	ACCOUNT,
	API_KEY,
	button,
	buttons,
	CONTINUE,
	DISCONNECT,
	ENDED,
	INSTANCE,
	OPEN,
	off,
	pass,
	planHost,
	planState,
	press,
	RECHECK_MS,
	SIGNED_IN,
	show,
	TURN_ON,
	text,
} from "./support/plan.tsx";

const CONNECT = ["ai.credential-connect", [INSTANCE]] as const;
const REMOVE = "Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.";
const APP_ONLY = "You can do this only in the DraftYak desktop app.";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const NEEDS_SIGN_IN = [
	["none", "Not signed in with ChatGPT.", [CONTINUE]],
	["signed-out", "DraftYak is signed out of ChatGPT.", [CONTINUE]],
	["reauth-required", ENDED, [CONTINUE, DISCONNECT]],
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
		screen.getByText(SIGNED_IN);
		expect(screen.getByText(ACCOUNT).tagName).toBe("BDI");
		expect(buttons()).toEqual([DISCONNECT]);
	});

	it.each([
		...NEEDS_SIGN_IN.map(([signIn]) => off(signIn)),
		...PLAN_OFF.map(([signIn]) => off(signIn)),
		planState(),
	])("says who pays, what is shared and how to stop (%o)", async (state) => {
		await show("provider", planHost(state).host);
		const terms = screen.getAllByRole("term").map((term) => term.textContent);
		expect(terms).toEqual(["Who pays", "What is shared", "How to stop"]);
		const [pays, shared, stop] = screen
			.getAllByRole("definition")
			.map((definition) => definition.textContent ?? "");
		expect(pays).toMatch(/^Your ChatGPT plan\. .*limits.*credits only if/);
		expect(shared).toContain("When you ask for a draft, OpenAI gets that conversation");
		expect(shared).toContain("DraftYak gets your ChatGPT account's name and email address");
		// It points at the control only while there is one.
		expect(stop?.startsWith("Once you are signed in, ")).toBe(!buttons().includes(DISCONNECT));
		expect(stop).toContain("hoose Disconnect and confirm with your PIN.");
		expect(stop).toContain("asks OpenAI to end its access");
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
		screen.getByText("While ChatGPT plan usage is off, this provider writes no drafts.");
		screen.getByText("OpenAI bills an API key separately, on top of your ChatGPT plan.");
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

	it.each<[DesktopReviewResult, string]>([
		["FORBIDDEN", "The hub doesn't let this device do this."],
		["STALE", "This changed after it was shown"],
		["UNAVAILABLE", "The approval window may not be open."],
	])("stays with the open approval when the next press opens none (%s)", async (result, line) => {
		const { host, adminOpen, readState } = planHost(off("reauth-required"));
		await show("provider", host);
		await press(CONTINUE);
		adminOpen.mockResolvedValue(result);
		await press(DISCONNECT);
		expect(screen.getByRole("alert").textContent).toContain(line);
		screen.getByText(OPEN);
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		screen.getByText(SIGNED_IN);
		expect(text()).not.toContain(OPEN);
	});

	it("waits for the result of the last approval, whatever an earlier one still brings", async () => {
		const { host, readState } = planHost(off("reauth-required"));
		await show("provider", host);
		await press(CONTINUE);
		await press(DISCONNECT);
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		screen.getByText(SIGNED_IN);
		screen.getByText(OPEN);
		readState.mockResolvedValue(off("signed-out", { account: null }));
		await pass(RECHECK_MS);
		screen.getByText("Disconnected. OpenAI confirmed the revocation.");
		await press(CONTINUE);
		screen.getByText(OPEN);
	});

	it("waits as long for each approval, however long the one before was open", async () => {
		const { host, readState } = planHost(off("reauth-required"));
		await show("provider", host);
		await press(CONTINUE);
		await pass(8 * 60_000);
		await press(DISCONNECT);
		await pass(8 * 60_000);
		screen.getByText(OPEN);
		readState.mockResolvedValue(off("signed-out", { account: null }));
		await pass(RECHECK_MS);
		screen.getByText("Disconnected. OpenAI confirmed the revocation.");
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
		screen.getByText(SIGNED_IN);
	});

	it("asks the hub on a timer only while an approval is open and a part shows it", async () => {
		const { host, readState } = planHost(off("none"));
		/** What still runs a minute later, when jsdom's own timer after a focus change is over. */
		const timers = async (): Promise<number> => {
			await pass(60_000);
			return vi.getTimerCount();
		};
		await show("provider", host);
		expect(await timers()).toBe(0);
		expect(readState).toHaveBeenCalledOnce();
		await press(CONTINUE);
		expect(await timers()).toBe(1);

		cleanup();
		const asked = readState.mock.calls.length;
		expect(await timers()).toBe(0);
		window.dispatchEvent(new Event("focus"));
		expect(readState).toHaveBeenCalledTimes(asked);

		// The owner may still be signing in, so a part that comes back asks on.
		await show("provider", host);
		expect(await timers()).toBe(1);
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		screen.getByText(SIGNED_IN);
		expect(await timers()).toBe(0);
	});

	it("waits for a slow answer instead of asking over it", async () => {
		const { host, readState } = planHost(off("none"));
		await show("provider", host);
		await press(CONTINUE);
		let answer: (answer: unknown) => void = () => undefined;
		readState.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		await pass(4 * RECHECK_MS);
		expect(readState).toHaveBeenCalledTimes(2);
		await act(async () => answer(planState()));
		screen.getByText(SIGNED_IN);
	});

	it("goes on with an open sign-in on the next screen, without starting over", async () => {
		const { host, readState } = planHost(off("none"));
		const { provider, billing } = planSlots(host);
		const [Routing, Drafting] = [provider.component, billing.component];
		const { rerender } = await act(async () => render(<Routing instanceId={INSTANCE} />));
		await press(CONTINUE);
		let answer: (answer: unknown) => void = () => undefined;
		readState.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		await act(async () => rerender(<Drafting instanceId={INSTANCE} />));
		screen.getByText("Not signed in with ChatGPT.");
		await act(async () => answer(off("none")));
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		screen.getByText("Using ChatGPT plan");
	});

	it("shows nothing old to a part that comes back after none was there", async () => {
		const { host, readState } = planHost(planState());
		await show("provider", host);
		cleanup();
		await pass(0);
		readState.mockImplementation(() => new Promise(() => undefined));
		await show("provider", host);
		screen.getByText("Checking the sign-in with ChatGPT");
		expect(text()).not.toContain(ACCOUNT);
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
		screen.getByText(SIGNED_IN);
	});

	it("gives the focus to the state when the button that had it goes away", async () => {
		const { host, readState } = planHost(off("none"));
		await show("provider", host);
		await press(CONTINUE);
		expect(document.activeElement).toBe(button(CONTINUE));
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		expect(document.activeElement?.textContent).toBe(SIGNED_IN);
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

	it("shows on the routing screen, whose add-provider form the API-key offer opens", async () => {
		const refuse = async () => "refused" as const;
		const addProvider = vi.fn(refuse);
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
								hosted: true,
								mode: PLAN_MODE,
								endpoint: "https://api.example.invalid/v1/responses",
								destination: "cloud-consumer-plan",
								model: "dytest-1",
								training: "may-train",
								state: "enabled",
								revision: 1,
							},
						]}
						removed={[]}
						accounts={[]}
						can={{
							approvalWindow: true,
							permissions: true,
							withdraw: true,
							choose: true,
							add: true,
							change: true,
							remove: true,
						}}
						intents={{
							requestPermission: refuse,
							withdrawPermission: refuse,
							chooseProvider: refuse,
							enterKey: refuse,
							addProvider,
							changeProvider: refuse,
							removeProvider: refuse,
							hideRemoved: () => {},
						}}
					/>,
				),
			);
			await press(API_KEY);
			screen.getByRole("dialog", { name: "Add a provider: Responses API" });
			expect(addProvider).not.toHaveBeenCalled();
			const type = (label: RegExp, value: string) =>
				fireEvent.change(screen.getByLabelText(label), { target: { value } });
			type(/^Name, for you/, "DYTEST new");
			type(/^Model, exactly/, "dytest-2");
			fireEvent.click(screen.getByRole("radio", { name: /^No\./ }));
			await press("Add it and open the approval window");
			expect(addProvider.mock.calls).toEqual([
				[
					{
						name: "DYTEST new",
						pluginId: "ai-responses-api",
						profile: "responses-api-v1",
						model: "dytest-2",
						training: "no-train",
						server: null,
					},
				],
			]);
			expect(adminOpen).not.toHaveBeenCalled();
		} finally {
			remove();
		}
	});
});

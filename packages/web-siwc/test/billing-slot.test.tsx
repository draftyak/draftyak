import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AiDraftingScreen,
	type AiDraftingScreenProps,
	addAiMode,
	openAddProvider,
} from "../../../apps/web/src/index.ts";
import { PLAN_MODE, type PlanHost, planSlots } from "../src/index.ts";
import {
	API_KEY,
	button,
	buttons,
	CONTINUE,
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
	showFailure,
	TURN_ON,
	text,
} from "./support/plan.tsx";

const IN_USE = "Using ChatGPT plan";
const MANAGE = "Manage usage";
const USAGE_URL = "https://chatgpt.com/settings/usage";
const CONNECT = ["ai.credential-connect", [INSTANCE]] as const;

const requestDraft = vi.fn(async (): Promise<void> => {});
let remove = (): void => {};

afterEach(() => {
	cleanup();
	remove();
	remove = () => {};
});

/** The app's own drafting screen, whose last draft failed if there is a reason. */
function Drafting({ reason }: { readonly reason?: string }): ReactElement {
	const provider = { id: INSTANCE, name: "DYTEST plan", model: "dytest-1", mode: PLAN_MODE };
	const failed = {
		id: "00000000000000000000000041",
		provider,
		startedBy: "owner",
		result: { status: "failed", reason, providerText: null },
	};
	const thread = {
		conversation: {
			channel: "email",
			id: "00000000000000000000000021",
			accountId: "00000000000000000000000001",
			workspaceId: null,
			assigneeUserId: null,
			archived: false,
			read: false,
			lastMessageAt: 0,
			threadId: "DYTEST-thread",
			subject: { untrusted: true, text: "DYTEST subject" },
			labelIds: [],
		},
		lastAttempt: reason === undefined ? null : failed,
		automaticRefusal: null,
	} as AiDraftingScreenProps["thread"];
	const intent = async (): Promise<void> => {};
	return (
		<AiDraftingScreen
			thread={thread}
			providers={[provider]}
			accounts={[]}
			styleNotes=""
			intents={{
				requestDraft,
				openSuggestion: () => {},
				saveStyleNotes: intent,
				requestAutomaticDrafting: intent,
				stopAutomaticDrafting: intent,
			}}
		/>
	);
}

/** The page's own link in a browser; the app gets no address at all. */
function expectBrowserLink(): void {
	const link = screen.getByRole("link", { name: MANAGE });
	expect(link.getAttribute("href")).toBe(USAGE_URL);
	expect(link.getAttribute("target")).toBe("_blank");
	expect(link.getAttribute("rel")).toBe("noreferrer");
	expect(buttons()).toEqual([]);
}

describe("the plan's billing line on the drafting screen", () => {
	it("names the plan and opens the usage page by its id in the app", async () => {
		const { host, adminOpen, openLink } = planHost(planState());
		const { container } = await show("billing", host);
		expect(screen.getByText(IN_USE).getAttribute("role")).toBe("status");
		expect(screen.queryByRole("link")).toBeNull();
		expect(container.innerHTML).not.toContain("https:");
		await press(MANAGE);
		expect(openLink.mock.calls).toEqual([["manage-usage"]]);
		expect(adminOpen).not.toHaveBeenCalled();
	});

	it("is an ordinary link in a browser", async () => {
		const { host } = planHost(planState({ path: null }), { approvals: null, openLink: null });
		await show("billing", host);
		screen.getByText(IN_USE);
		expectBrowserLink();
	});

	it("says when the app didn't open the page, without the error's text", async () => {
		const { host, openLink } = planHost(planState());
		openLink.mockRejectedValueOnce(new Error("DYTEST-CANARY"));
		await show("billing", host);
		await press(MANAGE);
		expect(screen.getByRole("alert").textContent).toBe("The page may not have opened. Try again.");
		expect(text()).not.toContain("DYTEST-CANARY");
		await press(MANAGE);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it.each([
		["none", [CONTINUE]],
		["signed-out", [CONTINUE]],
		["reauth-required", [CONTINUE]],
		["declined", [TURN_ON, API_KEY]],
		["signed-in", [TURN_ON, API_KEY]],
	] as const)(
		"shows the next step instead while the plan can't draft (%s)",
		async (signIn, shown) => {
			const { host, adminOpen } = planHost(off(signIn));
			await show("billing", host);
			expect(text()).not.toContain(IN_USE);
			expect(buttons()).toEqual(shown);
			await press(shown[0]);
			expect(adminOpen.mock.calls).toEqual([CONNECT]);
		},
	);
});

describe("what a failed draft on the plan leaves to the owner", () => {
	it.each(["RATE_LIMITED", "TRANSIENT"])("is to wait after %s", async (reason) => {
		const { host, readState } = planHost(planState());
		await showFailure(host, reason);
		screen.getByText("Wait a few minutes before you ask again.");
		expect(buttons()).toEqual([]);
		expect(readState).not.toHaveBeenCalled();
	});

	it("is the usage page once the plan's limit is used up", async () => {
		const { host, openLink } = planHost(planState());
		await showFailure(host, "QUOTA_EXCEEDED");
		screen.getByText(
			"Wait until your ChatGPT plan's limit resets, or see in ChatGPT what is left. ChatGPT's usage settings can let other apps use your credits after the limit.",
		);
		expect(buttons()).toEqual([MANAGE]);
		await press(MANAGE);
		expect(openLink.mock.calls).toEqual([["manage-usage"]]);
		cleanup();
		await showFailure({ ...host, openLink: null }, "QUOTA_EXCEEDED");
		expectBrowserLink();
	});

	it.each(["AUTH_EXPIRED", "AUTH_REVOKED"])("is a new sign-in after %s", async (reason) => {
		const { host, adminOpen } = planHost(off("reauth-required"));
		await showFailure(host, reason);
		expect(buttons()).toEqual([CONTINUE]);
		await press(CONTINUE);
		expect(adminOpen.mock.calls).toEqual([CONNECT]);
		cleanup();
		await showFailure(planHost(off("reauth-required", { path: "hub-app" })).host, reason);
		screen.getByText("Sign in from the DraftYak app on the hub's computer.");
		expect(buttons()).toEqual([]);
	});

	it("keeps the sign-in within reach if the hub still counts the old one", async () => {
		await showFailure(planHost(planState()).host, "AUTH_REVOKED");
		screen.getByText("If the next draft fails the same way, sign in again.");
		expect(buttons()).toEqual([CONTINUE]);
	});

	it.each(["PERMISSION_DENIED", "UNSUPPORTED"])("is an API key after %s", async (reason) => {
		const { host, adminOpen, openAddProvider: addProvider } = planHost(planState());
		await showFailure(host, reason);
		expect(buttons()).toEqual([API_KEY]);
		await press(API_KEY);
		expect(addProvider.mock.calls).toEqual([[{ plugin: "ai-responses-api", mode: "api-key" }]]);
		expect(adminOpen).not.toHaveBeenCalled();
	});

	it("is also plan usage when that is off", async () => {
		const { host, adminOpen } = planHost(off("signed-in"));
		await showFailure(host, "PERMISSION_DENIED");
		expect(buttons()).toEqual([TURN_ON, API_KEY]);
		await press(TURN_ON);
		expect(adminOpen.mock.calls).toEqual([CONNECT]);
	});

	it.each(["INVALID_INPUT", "refusal", "PROVIDER_POLICY_REFUSED", "DYTEST"])(
		"is nothing of its own after %s",
		async (reason) => {
			const { container } = await showFailure(planHost(planState()).host, reason);
			expect(container.innerHTML).toBe("");
		},
	);

	it.each([
		["AUTH_EXPIRED", CONTINUE],
		["PERMISSION_DENIED", API_KEY],
	])("can't be done in a browser (%s)", async (reason, name) => {
		const { host, openAddProvider: addProvider } = planHost(planState({ path: null }), {
			approvals: null,
		});
		await showFailure(host, reason);
		expect(button(name).getAttribute("aria-disabled")).toBe("true");
		screen.getByText("You can do this only in the DraftYak desktop app.");
		await press(name);
		expect(addProvider).not.toHaveBeenCalled();
	});

	it("shows below the failed draft, and says where an API key is added", async () => {
		const { host } = planHost(planState(), { openAddProvider });
		remove = addAiMode(planSlots(host));
		await act(async () => render(<Drafting reason="UNSUPPORTED" />));
		expect(text()).toContain("billing mode ChatGPT plan");
		await press(API_KEY);
		screen.getByText(
			'On the AI routing screen, choose "Add a provider: Responses API", then ask for the draft with it.',
		);
		expect(requestDraft).not.toHaveBeenCalled();
	});
});

describe("the plan's two parts on one drafting screen", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const billing = () => within(screen.getByRole("region", { name: "ChatGPT plan" }));
	const failure = () => within(screen.getByRole("region", { name: "After the failed draft" }));
	const click = (control: HTMLElement): Promise<void> =>
		act(async () => {
			fireEvent.click(control);
		});

	/** The screen with the plan chosen. The result lets the last draft fail. */
	async function showDrafting(host: PlanHost): Promise<(reason: string) => Promise<void>> {
		remove = addAiMode(planSlots(host));
		const { rerender } = await act(async () => render(<Drafting />));
		await click(screen.getByRole("radio"));
		return (reason) => act(async () => rerender(<Drafting reason={reason} />));
	}

	it("tells the end of the sign-in in both once a draft fails", async () => {
		const { host, readState } = planHost(planState());
		const fail = await showDrafting(host);
		billing().getByText(IN_USE);
		readState.mockResolvedValue(off("reauth-required"));
		await fail("AUTH_EXPIRED");
		billing().getByText(ENDED);
		failure().getByText(ENDED);
	});

	it("tells a sign-in from one part in both, though the window never lost the focus", async () => {
		const { host, readState } = planHost(off("reauth-required"));
		await (await showDrafting(host))("AUTH_EXPIRED");
		await click(failure().getByRole("button", { name: CONTINUE }));
		failure().getByText(OPEN);
		expect(billing().queryByText(OPEN)).toBeNull();
		readState.mockResolvedValue(planState());
		await pass(RECHECK_MS);
		billing().getByText(IN_USE);
		expect(billing().queryByRole("button", { name: CONTINUE })).toBeNull();
		failure().getByText(SIGNED_IN);
	});

	it("opens one approval at a time for both", async () => {
		const { host, adminOpen } = planHost(off("reauth-required"));
		await (await showDrafting(host))("AUTH_EXPIRED");
		adminOpen.mockImplementation(() => new Promise(() => undefined));
		await click(failure().getByRole("button", { name: CONTINUE }));
		failure().getByText("Opening the approval window");
		expect(billing().queryByText("Opening the approval window")).toBeNull();
		const other = billing().getByRole("button", { name: CONTINUE });
		expect(other.getAttribute("aria-disabled")).toBe("true");
		await click(other);
		expect(adminOpen).toHaveBeenCalledOnce();
	});
});

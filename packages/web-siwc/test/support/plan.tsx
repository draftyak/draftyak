import { act, fireEvent, type RenderResult, render, screen } from "@testing-library/react";
import { type Mock, vi } from "vitest";
import type { SiwcState } from "../../../protocol-siwc/src/siwc-state.ts";
import { type PlanApprovals, type PlanHost, planSlots } from "../../src/index.ts";

export const INSTANCE = "00000000000000000000000011";
export const ACCOUNT = "owner@example.invalid";

/** The hub's answer: signed in with plan usage on, unless a test says otherwise. */
export function planState(changes: Partial<SiwcState> = {}): SiwcState {
	return {
		signIn: "signed-in",
		planUsage: "on",
		account: ACCOUNT,
		notice: null,
		path: "hub",
		...changes,
	};
}

export const off = (signIn: SiwcState["signIn"], changes: Partial<SiwcState> = {}): SiwcState =>
	planState({ signIn, planUsage: "off", ...changes });

export interface PlanHostFixture {
	readonly host: PlanHost;
	readonly readState: Mock<PlanHost["readState"]>;
	readonly adminOpen: Mock<PlanApprovals["adminOpen"]>;
	readonly openLink: Mock<(id: string) => Promise<void>>;
	readonly openAddProvider: Mock<PlanHost["openAddProvider"]>;
}

export function planHost(answer: unknown, changes: Partial<PlanHost> = {}): PlanHostFixture {
	const readState = vi.fn<PlanHost["readState"]>().mockResolvedValue(answer);
	const adminOpen = vi.fn<PlanApprovals["adminOpen"]>().mockResolvedValue("opened");
	const openLink = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
	const openAddProvider = vi.fn<PlanHost["openAddProvider"]>().mockReturnValue(true);
	const host: PlanHost = {
		readState,
		approvals: { adminOpen },
		openLink,
		openAddProvider,
		...changes,
	};
	return { host, readState, adminOpen, openLink, openAddProvider };
}

export interface Shown {
	readonly container: HTMLElement;
	/** The same place in the page, for another instance. */
	readonly swap: (instanceId: string) => Promise<void>;
}

export async function show(part: "provider" | "billing", host: PlanHost): Promise<Shown> {
	const Slot = planSlots(host)[part].component;
	const view = await act(async () => render(<Slot instanceId={INSTANCE} />));
	return {
		container: view.container,
		swap: (instanceId) => act(async () => view.rerender(<Slot instanceId={instanceId} />)),
	};
}

export async function showFailure(host: PlanHost, reason: string): Promise<RenderResult> {
	const Failure = planSlots(host).billing.failure;
	if (Failure === undefined) throw new Error("DYTEST failure part missing");
	return act(async () => render(<Failure instanceId={INSTANCE} reason={reason} />));
}

export const CONTINUE = "Continue with ChatGPT";
export const TURN_ON = "Turn on ChatGPT plan usage";
export const API_KEY = "Use an OpenAI API key instead";
export const DISCONNECT = "Disconnect";

export const button = (name: string): HTMLElement => screen.getByRole("button", { name });
export const buttons = (): (string | null)[] =>
	screen.queryAllByRole("button").map((each) => each.textContent);
export const press = (name: string): Promise<void> =>
	act(async () => {
		fireEvent.click(button(name));
	});
/** How often the hub is asked while an approval is open. */
export const RECHECK_MS = 2_000;
export const pass = (ms: number): Promise<void> =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
export const text = (): string => document.body.textContent ?? "";
/** What the owner reads where the approval was asked for, until the hub says something else. */
export const OPEN = "Confirm or cancel in the approval window. The result shows here.";
export const SIGNED_IN = "Signed in with ChatGPT. ChatGPT plan usage is on.";
export const ENDED = "The sign-in with ChatGPT ended. Sign in again to use your plan.";

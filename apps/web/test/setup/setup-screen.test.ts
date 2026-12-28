// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	DesktopShellError,
	type ShellMode,
	type ShellState,
} from "../../src/desktop/desktop-bridge.ts";
import {
	SetupScreen,
	type SetupScreenProps,
	type SetupShell,
} from "../../src/setup/SetupScreen.tsx";

type Held = Pick<ShellState, "mode">;
interface Choice {
	readonly mode: ShellMode;
	readonly answer: PromiseWithResolvers<Held>;
}
interface FakeShell extends SetupShell {
	readonly choices: readonly Choice[];
	readonly state: ReturnType<typeof vi.fn<SetupShell["state"]>>;
}

function fakeShell(mode: ShellMode | null = null): FakeShell {
	const choices: Choice[] = [];
	return {
		choices,
		state: vi.fn(async () => ({ mode })),
		selectMode(chosen) {
			const answer = Promise.withResolvers<Held>();
			choices.push({ mode: chosen, answer });
			return answer.promise;
		},
	};
}

function open(shell: SetupShell | null, more: Omit<SetupScreenProps, "shell"> = {}): void {
	render(
		createElement(
			StrictMode,
			null,
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(SetupScreen, { shell, ...more }),
			),
		),
	);
}
const radio = (name: RegExp): HTMLInputElement => screen.getByRole("radio", { name });
const hub = (): HTMLInputElement => radio(/On this computer/);
const connect = (): HTMLInputElement => radio(/Connect to my hub/);
const button = (name: RegExp): HTMLButtonElement => screen.getByRole("button", { name });
const choices = (): HTMLFieldSetElement => screen.getByRole("group");
async function ready(): Promise<void> {
	await waitFor(() => expect(choices().disabled).toBe(false));
}
async function settle(shell: FakeShell, how: (choice: Choice) => void): Promise<void> {
	const choice = shell.choices.at(-1);
	if (choice === undefined) throw new Error("DYTEST no choice sent");
	await act(async () => how(choice));
}

afterEach(() => {
	cleanup();
	onlineManager.setOnline(true);
});

it("offers nothing to save in a browser", () => {
	open(null);
	expect(screen.getByText("Open the desktop app to save your choice.")).toBeTruthy();
	expect(choices().disabled).toBe(true);
	expect(button(/Save choice/).disabled).toBe(true);
});

it("says what the hub keeps and promises no more", () => {
	open(null);
	expect(
		screen.getByText("Your hub keeps your conversations. Your decisions stay yours."),
	).toBeTruthy();
});

it("shows the choice that the native app already holds", async () => {
	open(fakeShell("connect"));
	await ready();
	expect(connect().checked).toBe(true);
	expect(screen.getByText("Saved for this session")).toBeTruthy();
	expect(button(/Save choice/).disabled).toBe(true);
});

it("calls a choice saved only after the native app confirmed it", async () => {
	const shell = fakeShell();
	open(shell);
	await ready();
	expect(screen.getByText("You can change this choice.")).toBeTruthy();
	expect(button(/Save choice/).disabled).toBe(true);
	fireEvent.click(hub());
	button(/Save choice/).focus();
	fireEvent.click(button(/Save choice/));
	const saving = await screen.findByRole("button", { name: /Saving…/ });
	expect(saving.getAttribute("aria-disabled")).toBe("true");
	expect(document.activeElement).toBe(saving);
	fireEvent.click(saving);
	expect(shell.choices).toHaveLength(1);
	expect(choices().disabled).toBe(true);
	expect(screen.queryByText("Saved for this session")).toBeNull();
	await settle(shell, ({ answer }) => answer.resolve({ mode: "hub" }));
	await screen.findByText("Saved for this session");
	expect(hub().checked).toBe(true);
	fireEvent.click(connect());
	fireEvent.click(button(/Save choice/));
	await waitFor(() => expect(shell.choices).toHaveLength(2));
	await settle(shell, ({ answer }) => answer.resolve({ mode: "connect" }));
	await screen.findByText("Connect to a hub");
	expect(shell.choices.map(({ mode }) => mode)).toEqual(["hub", "connect"]);
});

it("keeps a refused choice unsaved and lets the owner try again", async () => {
	const shell = fakeShell("connect");
	open(shell);
	await ready();
	fireEvent.click(hub());
	fireEvent.click(button(/Save choice/));
	await waitFor(() => expect(shell.choices).toHaveLength(1));
	await settle(shell, ({ answer }) => answer.reject(new DesktopShellError("HUB_MODE_FIXED")));
	expect((await screen.findByRole("alert")).textContent).toMatch(
		/^Your choice wasn't saved[.] DraftYak is already at work.*Code: HUB_MODE_FIXED$/,
	);
	expect(screen.getByText("Connect to a hub")).toBeTruthy();
	fireEvent.click(button(/Try again/));
	await waitFor(() => expect(shell.choices).toHaveLength(2));
	await settle(shell, ({ answer }) => answer.resolve({ mode: "hub" }));
	await screen.findByText("This computer");
	expect(screen.queryByRole("alert")).toBeNull();
});

it("offers no choice while the native app cannot be read, and reads it again on request", async () => {
	const shell = fakeShell("hub");
	shell.state.mockRejectedValueOnce(new Error("DYTEST unavailable"));
	open(shell);
	expect((await screen.findByRole("alert")).textContent).toContain("We couldn’t read your choice.");
	expect(choices().disabled).toBe(true);
	expect(screen.getByText("You can’t change this choice yet.")).toBeTruthy();
	expect(screen.queryByText("You can change this choice.")).toBeNull();
	fireEvent.click(button(/Retry/));
	await ready();
	expect(screen.queryByText("You can’t change this choice yet.")).toBeNull();
	expect(hub().checked).toBe(true);
	expect(shell.state).toHaveBeenCalledTimes(2);
});

it("reads and saves the choice while the computer is offline", async () => {
	onlineManager.setOnline(false);
	const shell = fakeShell();
	open(shell);
	await ready();
	fireEvent.click(hub());
	fireEvent.click(button(/Save choice/));
	await waitFor(() => expect(shell.choices).toHaveLength(1));
	await settle(shell, ({ answer }) => answer.resolve({ mode: "hub" }));
	await screen.findByText("Saved for this session");
});

it("says what went wrong before the choice until a new choice is refused", async () => {
	const shell = fakeShell();
	open(shell, { problem: "HUB_FOLDER_NOT_CLEARED" });
	await ready();
	expect(screen.getByRole("alert").textContent).toMatch(
		/^The files of the old hub.*Code: HUB_FOLDER_NOT_CLEARED$/,
	);
	fireEvent.click(connect());
	fireEvent.click(button(/Save choice/));
	await waitFor(() => expect(shell.choices).toHaveLength(1));
	await settle(shell, ({ answer }) => answer.reject(new Error("DYTEST private")));
	await waitFor(() =>
		expect(screen.getByRole("alert").textContent).toMatch(/Code: SHELL_UNAVAILABLE$/),
	);
	expect(document.body.textContent).not.toContain("DYTEST");
});

it("adds what its host offers for a refused choice", async () => {
	const helpFor = vi.fn((code: string) => createElement("p", null, `DYTEST help for ${code}`));
	const shell = fakeShell();
	open(shell, { helpFor });
	await ready();
	expect(helpFor).not.toHaveBeenCalled();
	fireEvent.click(hub());
	fireEvent.click(button(/Save choice/));
	await waitFor(() => expect(shell.choices).toHaveLength(1));
	await settle(shell, ({ answer }) => answer.reject(new DesktopShellError("HUB_MODE_DAMAGED")));
	expect(await screen.findByText("DYTEST help for HUB_MODE_DAMAGED")).toBeTruthy();
});

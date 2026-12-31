import { type ApiAiInstance, ApiClientError, type ApiDraftRun } from "@draftyak/client";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DraftRevision } from "@draftyak/protocol/entities/draft";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftComposer } from "../../src/composer/DraftComposer.tsx";
import { DraftPane, type DraftPaneProps } from "../../src/composer/DraftPane.tsx";
import { SuggestReplyPanel } from "../../src/features/ai-drafting/SuggestReplyPanel.tsx";
import { addAiMode } from "../../src/features/ai-modes.ts";
import {
	ACCOUNT,
	answerReading,
	type Call,
	type CallName,
	CONVERSATION,
	closeHarnesses,
	current,
	DRAFT,
	type Harness,
	type HubState,
	harness,
	id,
	OTHER_CONVERSATION,
	OTHER_DRAFT,
	proposal,
	ready,
	revision,
} from "./draft-fixtures.ts";

const RUN = id(60);
const OTHER_RUN = id(61);
const PROVIDER = id(50);
const MARKUP =
	'<img src=x onerror="alert(1)"><a href="https://example.invalid">Approve</a><button>Send</button>';

function run(changes: Partial<ApiDraftRun> = {}): ApiDraftRun {
	return {
		id: RUN,
		draftId: DRAFT,
		accountId: ACCOUNT,
		instanceId: PROVIDER,
		state: "RUNNING",
		reason: null,
		destination: null,
		model: "dytest-model",
		tokens: null,
		draftRev: null,
		ownerNotes: null,
		questions: [],
		omittedMessages: null,
		truncatedCharacters: null,
		retryAt: null,
		startedAt: 1_000,
		finishedAt: null,
		...changes,
	};
}
function provider(changes: Partial<ApiAiInstance> = {}): ApiAiInstance {
	return {
		id: PROVIDER,
		name: "DYTEST one",
		pluginId: "ai-messages-api",
		profile: "dytest-profile",
		endpoint: "https://models.example.invalid/v1",
		model: "dytest-model",
		destination: "cloud",
		training: "no-train",
		state: "enabled",
		configurationRevision: 1,
		...changes,
	};
}
const succeeded = (changes: Partial<ApiDraftRun> = {}): ApiDraftRun =>
	run({
		state: "SUCCEEDED",
		destination: "local",
		tokens: { input: 1200, output: 80 },
		draftRev: 3,
		ownerNotes: "DYTEST check the date",
		questions: ["DYTEST Is Friday right?"],
		omittedMessages: 0,
		truncatedCharacters: 0,
		finishedAt: 2_000,
		...changes,
	});
const failed = (reason: string, changes: Partial<ApiDraftRun> = {}): ApiDraftRun =>
	run({
		state: reason === "CANCELLED" ? "CANCELLED" : "FAILED",
		// A newer hub can name one that this page doesn't know.
		reason: reason as ApiDraftRun["reason"],
		destination: "cloud",
		tokens: { input: null, output: 0 },
		finishedAt: 2_000,
		...changes,
	});
const answer = (outcome: string, changes: object = {}) => ({
	outcome,
	refusal: null,
	run: null,
	...changes,
});
/** A revision that a run wrote names that run as its author. */
function suggested(rev = 3, runId = RUN): CurrentDraft {
	const { draft, revision } = current(rev, `Suggested text ${rev}`, "ai");
	return { draft, revision: { ...revision, author: { kind: "ai", id: runId } } };
}

function pane(h: Harness, props: Partial<DraftPaneProps> = {}) {
	return createElement(DraftPane, {
		controller: h.controller,
		accountId: ACCOUNT,
		conversationId: CONVERSATION,
		suggestions: h.suggestions(),
		renderInbox: (composer) =>
			composer.status === "ready" ? createElement(DraftComposer, composer.props) : null,
		...props,
	});
}
const answered = (h: Harness, state: HubState): Promise<void> => act(() => answerReading(h, state));
const reply = (h: Harness, name: CallName, value: unknown): Promise<void> =>
	act(() => h.waiting(name).answer(value));
const fail = (h: Harness, name: CallName, error?: unknown): Promise<void> =>
	act(() => h.waiting(name).fail(error));
/** Answers the look at the revision before the oldest loaded one, which is the last of these. */
const lookedBack = (h: Harness, ...revisions: readonly DraftRevision[]): Promise<void> =>
	reply(h, "history", { draftId: DRAFT, revisions, nextAfterRev: null });
const pass = (ms: number): Promise<unknown> => act(() => vi.advanceTimersByTimeAsync(ms));
const event = (h: Harness): void =>
	act(() => {
		void h.controller.refetch(new AbortController().signal).catch(() => {});
	});

async function shown(
	state: HubState = { current: current(2) },
	options?: Parameters<typeof harness>[0],
) {
	const h = harness(options);
	const view = render(pane(h));
	await answered(h, state);
	const newest = state.current?.revision;
	if (newest !== undefined && h.names().includes("history"))
		await lookedBack(h, revision(newest.rev - 1, "DYTEST another text"), newest);
	return Object.assign(h, { view });
}

const panel = (): HTMLElement => screen.getByRole("region", { name: "Suggest a reply" });
const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });
const askButton = (): HTMLButtonElement => button("Suggest a reply");
const press = (target: HTMLElement): void => {
	target.focus();
	fireEvent.click(target);
};
const off = (target: HTMLElement): boolean => target.getAttribute("aria-disabled") === "true";
const why = (target: HTMLElement): string =>
	document.getElementById(target.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
const news = (): string | null => within(panel()).getByRole("status").textContent;
const problem = (): string | null | undefined => within(panel()).queryByRole("alert")?.textContent;
const calls = (h: Harness, name: CallName): readonly Call[] =>
	h.calls.filter((call) => call.name === name);
const body = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: "Draft body" });
const words = (): HTMLTextAreaElement =>
	screen.getByRole("textbox", { name: "What should the reply say? (optional)" });
const write = (field: HTMLTextAreaElement, value: string): void => {
	fireEvent.change(field, { target: { value } });
};
/** The rows of a part of the panel, each with the values that stand below its name. */
function facts(name: string): Record<string, string> {
	const rows: Record<string, string> = {};
	let last = "";
	for (const { tagName, textContent } of within(panel())
		.getByRole("region", { name })
		.querySelectorAll("dt, dd")) {
		if (tagName === "DT") last = textContent ?? "";
		else rows[last] = [rows[last], textContent].filter(Boolean).join(" | ");
	}
	return rows;
}
const LAST = "About the last attempt";
const PROVIDERS = "Go to your AI providers";
const LEFT_OUT =
	"of this conversation: the oldest if it is long, and mail that nobody you answer has sent or got";
const WRITING = "The suggestion is being written. This can take a few minutes.";
const IN_EDITOR = "The suggestion is in the editor now, as revision 3. Check it before you use it.";

/** Presses the button and lets the hub start a run. */
async function started(h: Harness, changes: object = {}): Promise<void> {
	press(askButton());
	await reply(h, "ask", answer("started", { run: run(), ...changes }));
}
/** Lets the page look at the run once more and answers with this. */
async function looked(h: Harness, value: ApiDraftRun): Promise<void> {
	await pass(5_000);
	await reply(h, "run", value);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
	cleanup();
	await closeHarnesses();
	vi.useRealTimers();
});

describe("asking for a suggestion", () => {
	it("asks once for the revision on the screen and brings the suggestion into the editor", async () => {
		const h = await shown();
		write(words(), "Say yes");
		press(askButton());
		press(askButton());
		expect(calls(h, "ask").map(({ args }) => args)).toEqual([
			[{ draftId: DRAFT, expectedRev: 2, instruction: "Say yes", routingRevision: null }],
		]);
		expect(news()).toBe("Asking your hub for a suggestion.");
		await reply(h, "ask", answer("started", { run: run() }));
		expect(news()).toBe(WRITING);
		expect(off(askButton())).toBe(true);
		press(askButton());
		expect(facts(LAST)).toEqual({
			Model: "dytest-model",
			"Where it runs": "nothing was sent to it yet",
		});
		expect(h.openCalls()).toEqual([]);
		await pass(1_000);
		await reply(h, "run", run({ destination: "local" }));
		expect(facts(LAST)["Where it runs"]).toBe("on the computer that your hub runs on");
		await pass(1_499);
		expect(h.openCalls()).toEqual([]);
		await pass(1);
		await reply(h, "run", succeeded());
		expect(news()).toBe("The suggestion is ready and is being loaded.");
		await answered(h, { current: suggested() });
		expect(body().value).toBe("Suggested text 3");
		expect(news()).toBe(IN_EDITOR);
		expect(problem()).toBeUndefined();
		expect(facts("About the suggestion in revision 3")).toEqual({
			Model: "dytest-model",
			"Where it runs": "on the computer that your hub runs on",
			Tokens: "1200 read, 80 written",
			"What the model tells you": "DYTEST check the date",
			"What the model couldn't know": "DYTEST Is Friday right?",
		});
		expect(words().value).toBe("Say yes");
		expect(off(askButton())).toBe(false);
		await pass(60_000);
		expect(calls(h, "run").map(({ args }) => args)).toEqual([[RUN], [RUN]]);
		expect(calls(h, "ask")).toHaveLength(1);
	});

	it("looks at the run at once when its revision is on the screen first", async () => {
		const h = await shown();
		await started(h);
		event(h);
		await answered(h, { current: suggested() });
		expect(calls(h, "run")).toHaveLength(1);
		await reply(h, "run", succeeded());
		await answered(h, { current: suggested() });
		expect(news()).toBe(IN_EDITOR);
		expect(calls(h, "run")).toHaveLength(1);
	});

	it("isn't started by the second click of a double click or by a key held down", async () => {
		const h = await shown();
		fireEvent.click(askButton(), { detail: 2 });
		expect(h.openCalls()).toEqual([]);
		expect(fireEvent.keyDown(askButton(), { key: "Enter", repeat: true })).toBe(false);
		expect(fireEvent.keyDown(askButton(), { key: "Enter" })).toBe(true);
		expect(fireEvent.keyDown(words(), { key: "Enter", repeat: true })).toBe(true);
	});

	it("says why the hub suggested nothing by itself, where that is known", async () => {
		const h = await shown();
		expect(panel().textContent).not.toContain("Not suggested automatically.");
		h.view.rerender(
			createElement(SuggestReplyPanel, {
				suggestions: h.suggestions(),
				snapshot: ready(h),
				automaticRefusal: "mailing-list",
			}),
		);
		expect(panel().textContent).toContain(
			"Not suggested automatically. It came through a mailing list.",
		);
	});

	it("says before anything is asked what a suggestion does and who gets what", async () => {
		await shown();
		const text = panel().textContent ?? "";
		expect(text).toContain(
			"becomes the next revision of this reply and takes the place of its text",
		);
		expect(text).toContain("stays in the revision history. No mail is sent.");
		expect(text).toContain("but not the text of your reply");
		const notice = within(panel()).getByRole("note", { name: "AI reliability" });
		const controls = [...panel().querySelectorAll<HTMLElement>("a, button, input, textarea")];
		expect(controls.map((element) => element.textContent)).toEqual(["", "Suggest a reply"]);
		for (const control of controls)
			expect(notice.compareDocumentPosition(control)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	});
});

describe("the provider of the account", () => {
	const gets =
		" gets the messages of this conversation and what you write here, but not the text of your reply.";
	const unnamed = `The AI provider of this account${gets}`;
	const named = `DYTEST one, which runs on the internet,${gets}`;
	const OTHER = id(51);
	const both = [provider(), provider({ id: OTHER, name: "DYTEST other", destination: "local" })];
	const other = `DYTEST other, which runs on the computer that your hub runs on,${gets}`;
	const text = () => panel().textContent;
	/** What the hub says about the account's provider. Each choice has another revision. */
	const uses = (providerId: string, revision = 4) => ({ providerId, refusal: null, revision });
	const none = (refusal: string, revision = 4) => ({ providerId: null, refusal, revision });
	async function asked(providers = [provider()]) {
		const h = await shown(undefined, { route: true });
		h.providers = providers;
		expect(text()).toContain(unnamed);
		expect(calls(h, "route").map(({ args }) => args)).toEqual([[ACCOUNT]]);
		return h;
	}
	/** The owner goes to another page and comes back. No event comes meanwhile. */
	function comeBack(h: Awaited<ReturnType<typeof asked>>): void {
		h.view.unmount();
		h.view = render(pane(h));
	}
	const revisions = (h: Harness) =>
		calls(h, "ask").map(({ args }) => (args[0] as { routingRevision: unknown }).routingRevision);

	it("is named with its place before anything is asked for", async () => {
		const h = await asked();
		await reply(h, "route", uses(PROVIDER));
		expect(text()).toContain(named);
		expect(calls(h, "ask")).toEqual([]);
	});

	it("is named without a place while the hub doesn't know that", async () => {
		const h = await asked([provider({ destination: null })]);
		await reply(h, "route", uses(PROVIDER));
		expect(text()).toContain(`DYTEST one${gets}`);
	});

	it.each([
		["not-chosen", "No AI provider is chosen for this account"],
		[
			"provider",
			"The AI provider that you chose for this account isn't in use any more, or its address leads somewhere else now",
		],
		["not-allowed", "This account's messages may not go to its AI provider"],
		["account", "This account is paused, disconnected or signed out"],
	])(
		"is missing after %s, but only the hub's answer to a request decides",
		async (refusal, words) => {
			const h = await asked();
			await reply(h, "route", none(refusal));
			expect(text()).toContain(`${words}, so your hub can't suggest a reply now.`);
			expect(text()).not.toContain(gets);
			await started(h);
			expect(news()).toBe(WRITING);
		},
	);

	it.each(["unavailable", "dytest-later"])(
		"isn't said to get anything while the hub can't tell which one it is (%s)",
		async (refusal) => {
			const h = await asked();
			await reply(h, "route", none(refusal));
			expect(text()).toContain("Your hub can't tell now which AI provider this account has.");
			expect(text()).not.toContain(gets);
			expect(off(askButton())).toBe(false);
		},
	);

	it("isn't named if the hub doesn't answer or names an unknown one", async () => {
		const h = await asked();
		await reply(h, "route", uses(OTHER));
		expect(text()).toContain(unnamed);
		event(h);
		await answered(h, { current: current(2) });
		await fail(h, "route");
		expect(text()).toContain(unnamed);
	});

	const own = { pluginId: "ai-chat-completions", profile: "chat-completions-v1" };
	const PAYS = "Drafts use your own API key, and the AI provider bills that account.";
	it.each([
		["a hosted one", { profile: "messages-api-v1" }, true],
		["the owner's server elsewhere", own, true],
		[
			"the owner's server on this computer",
			{ ...own, endpoint: "http://127.0.0.1:1234/v1" },
			false,
		],
	])("comes with who pays for its suggestions: %s", async (_which, changes, bills) => {
		const h = await asked([provider(changes)]);
		expect(text()).not.toContain(PAYS);
		await reply(h, "route", uses(PROVIDER));
		expect(text()).toContain(named);
		expect(text()?.includes(PAYS)).toBe(bills);
	});

	it("comes with an added mode's own words about that, also when they arrive later", async ({
		onTestFinished,
	}) => {
		const h = await asked([provider({ pluginId: "dytest-ai", profile: "responses-api-v1" })]);
		await reply(h, "route", uses(PROVIDER));
		expect(text()).toContain(named);
		const mode = "dytest-mode";
		act(() =>
			onTestFinished(
				addAiMode({
					provider: { mode, component: () => null },
					billing: {
						mode,
						label: "DYTEST billing",
						component: ({ instanceId }) => `DYTEST plan pays for ${instanceId}`,
					},
					plugin: { id: "dytest-ai", label: "DYTEST plan", profiles: ["responses-api-v1"] },
				}),
			),
		);
		expect(text()).toContain(`DYTEST plan pays for ${PROVIDER}`);
	});

	it("is read again with the reply, and only the newest answer counts", async () => {
		const h = await asked(both);
		const older = h.waiting("route");
		event(h);
		await answered(h, { current: current(2) });
		const [, newer] = calls(h, "route");
		await act(() => newer?.answer(uses(OTHER)));
		await act(() => older.answer(uses(PROVIDER)));
		expect(text()).toContain(other);
		event(h);
		await answered(h, { current: current(2) });
		await fail(h, "route");
		expect(text()).toContain(unnamed);
	});

	it("is asked for anew when the owner comes back, and the old name is gone at once", async () => {
		const h = await asked(both);
		await reply(h, "route", uses(PROVIDER));
		expect(text()).toContain(named);
		comeBack(h);
		expect(text()).toContain(unnamed);
		await reply(h, "route", uses(OTHER, 5));
		expect(text()).toContain(other);
		expect(calls(h, "list")).toHaveLength(1);
	});

	it("isn't what an answer says that was on its way while the owner chose", async () => {
		const h = await asked(both);
		const older = h.waiting("route");
		comeBack(h);
		const [, newer] = calls(h, "route");
		await act(() => newer?.answer(uses(OTHER, 5)));
		await act(() => older.answer(uses(PROVIDER)));
		expect(text()).toContain(other);
	});

	it("is asked for only while a panel shows it, and forgotten with the reply", async () => {
		const h = await asked();
		const late = h.waiting("route");
		h.view.unmount();
		event(h);
		await answered(h, { current: current(2) });
		expect(calls(h, "route")).toHaveLength(1);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		await act(() => late.answer(uses(PROVIDER)));
		expect(h.suggestions().get(DRAFT).route).toBeNull();
	});

	it("isn't named by an older list, whose place may not hold any more", async () => {
		const h = await asked();
		await reply(h, "route", uses(PROVIDER));
		h.providers = null;
		event(h);
		await answered(h, { current: current(2) });
		await reply(h, "route", uses(PROVIDER, 5));
		expect(text()).toContain(unnamed);
		press(askButton());
		expect(revisions(h)).toEqual([null]);
	});

	it.each([
		["with its name", uses(PROVIDER, 7), named, 7],
		["as missing", none("not-chosen", 5), "No AI provider is chosen", 5],
		["not at all, as the hub lists it no longer", uses(OTHER, 5), unnamed, null],
	])("goes with the request as it stood there: %s", async (_how, route, words, revision) => {
		const h = await asked();
		await reply(h, "route", route);
		expect(text()).toContain(words);
		press(askButton());
		expect(revisions(h)).toEqual([revision]);
	});

	it("isn't asked if the owner saw another one, and is named before the next request", async () => {
		const h = await asked(both);
		await reply(h, "route", uses(PROVIDER));
		press(askButton());
		await reply(h, "ask", answer("refused", { refusal: "CHOICE_CHANGED" }));
		expect(problem()).toBe(
			"The choice of this account's AI provider has changed, so nothing was started. Look above who gets the messages now before you ask again.",
		);
		expect(news()).toBe("");
		expect(text()).toContain(unnamed);
		await reply(h, "route", uses(OTHER, 5));
		expect(text()).toContain(other);
		press(askButton());
		expect(revisions(h)).toEqual([4, 5]);
		expect(problem()).toBeUndefined();
		expect(calls(h, "list")).toHaveLength(1);
	});

	it.each([
		"NOT_CHOSEN",
		"NOT_ALLOWED",
		"DISABLED",
		"MODEL_MISSING",
		"KEY_MISSING",
		"PLUGIN_OFF",
		"CONSENT_MISSING",
		"ACCOUNT_INACTIVE",
		"DYTEST_LATER",
	])("isn't named any more after the hub refused with %s", async (refusal) => {
		const h = await asked();
		await reply(h, "route", uses(PROVIDER));
		press(askButton());
		await reply(h, "ask", answer("refused", { refusal }));
		expect(text()).toContain(unnamed);
		await reply(h, "route", none("not-allowed"));
		expect(text()).toContain("This account's messages may not go to its AI provider");
		expect(text()).not.toContain(gets);
	});

	it("is asked for anew when a run has another one or wasn't allowed to use it", async () => {
		const h = await asked(both);
		await reply(h, "route", uses(PROVIDER));
		press(askButton());
		await reply(h, "ask", answer("busy", { run: run({ instanceId: OTHER }) }));
		await reply(h, "route", uses(OTHER, 5));
		expect(text()).toContain(other);
		await looked(h, failed("ROUTE_REFUSED", { instanceId: OTHER }));
		expect(text()).toContain(unnamed);
		await reply(h, "route", none("not-allowed", 5));
		await started(h);
		await reply(h, "route", uses(PROVIDER, 6));
		await looked(h, failed("TIMED_OUT"));
		expect(text()).toContain(named);
		expect(calls(h, "route")).toHaveLength(4);
	});

	it.each(["not-chosen", "provider", "not-allowed"])(
		"can be set up on another page after %s, if the application has it",
		async (refusal) => {
			const h = await asked();
			await reply(h, "route", none(refusal));
			expect(screen.queryByRole("button", { name: PROVIDERS })).toBeNull();
			const open = vi.fn();
			h.view.rerender(pane(h, { onOpenProviders: open }));
			press(button(PROVIDERS));
			expect(open).toHaveBeenCalledOnce();
		},
	);

	it("leads nowhere if the owner can't change the reason on that page", async () => {
		const h = await asked();
		h.view.rerender(pane(h, { onOpenProviders: vi.fn() }));
		await reply(h, "route", none("account"));
		expect(screen.queryByRole("button", { name: PROVIDERS })).toBeNull();
	});

	it("isn't asked for again once the reply was sent", async () => {
		const h = await shown(undefined, { route: true });
		event(h);
		await answered(h, { current: current(2, undefined, undefined, { state: "sent" }) });
		expect(calls(h, "route")).toHaveLength(1);
	});
});

describe("how a run can end", () => {
	it.each([
		["KEY_REFUSED", "The AI provider didn't accept its key or its sign-in."],
		[
			"REQUEST_REFUSED",
			"The AI provider didn't accept the request. It may not offer the chosen model.",
		],
		["RATE_LIMITED", "The AI provider is limiting requests right now."],
		["QUOTA_EXCEEDED", "Your usage limit with the AI provider is used up."],
		["TIMED_OUT", "The AI provider took too long or wrote too much, so your hub stopped it."],
		["UNAVAILABLE", "The AI provider couldn't be reached or had a problem."],
		["ROUTE_REFUSED", "This account's messages weren't allowed to go to the AI provider."],
		["INVALID_OUTPUT", "The AI provider's answer couldn't be used as a reply."],
		["REFUSED", "The AI provider refused to write this reply."],
		["TRUNCATED", "The AI provider stopped before the reply was complete."],
		["UNEXPECTED", "The AI provider stopped for an unexpected reason."],
		["INTERRUPTED", "Your hub stopped or restarted while the suggestion was being written."],
		["DYTEST_LATER", "The suggestion failed for a reason this page doesn't know."],
	])("says what %s means, keeps the reply and tries nothing else", async (reason, text) => {
		const h = await shown();
		await started(h);
		await looked(h, failed(reason));
		expect(problem()).toBe(`${text} No other AI provider was tried.`);
		expect(news()).toBe("");
		expect(facts(LAST)).toEqual({
			Model: "dytest-model",
			"Where it runs": "on the internet",
			Tokens: "not known",
		});
		expect(body().value).toBe("Saved text 2");
		expect(off(askButton())).toBe(false);
		expect(h.openCalls()).toEqual([]);
	});

	it.each([
		["REQUEST_REFUSED", /didn't accept the request\. It may not have the chosen model\. No other/u],
		["TIMED_OUT", /Load the model in its own program first, then ask again\. No other/u],
		["UNAVAILABLE", /Check that it is running, then ask again\. No other/u],
		["INVALID_OUTPUT", /^The AI provider's answer couldn't be used as a reply\. No other/u],
	])("says what the owner can do after %s from a server of their own", async (reason, text) => {
		const h = await shown();
		await started(h);
		await looked(h, failed(reason, { destination: "local" }));
		expect(problem()).toMatch(text);
		expect(facts(LAST)).toMatchObject({
			"Where it runs": "on the computer that your hub runs on",
		});
	});

	it("reads the reply again when a change of what the run began with ended it", async () => {
		const h = await shown();
		await started(h);
		await looked(h, failed("DRAFT_CHANGED"));
		expect(problem()).toBe(
			"The reply, its conversation or its account changed while the suggestion was being written, so the suggestion was dropped. No other AI provider was tried.",
		);
		await answered(h, { current: current(3, "Their text") });
		expect(body().value).toBe("Their text");
	});

	it("tells when the provider wants to be asked again and what it counted", async () => {
		const h = await shown();
		await started(h);
		const retryAt = Date.UTC(2027, 0, 1, 16);
		await looked(h, failed("RATE_LIMITED", { retryAt, tokens: { input: null, output: 7 } }));
		expect(facts(LAST)).toMatchObject({
			Tokens: "an unknown number read, 7 written",
			"The AI provider asks you to wait until": "2027-01-01 16:00:00 UTC",
		});
	});

	it("goes on looking while the hub can't be reached", async () => {
		const h = await shown();
		await started(h);
		await pass(1_000);
		await fail(h, "run", new ApiClientError("CLIENT_UNAVAILABLE"));
		expect(news()).toContain("Your hub doesn't answer at the moment.");
		expect(off(askButton())).toBe(true);
		await pass(1_500);
		await reply(h, "run", run());
		expect(news()).toBe(WRITING);
		await looked(h, failed("REFUSED"));
		expect(problem()).toContain("refused to write this reply");
	});

	it("never waits longer than five seconds for the next look", async () => {
		const h = await shown();
		await started(h);
		for (let look = 0; look < 7; look++) await looked(h, run());
		expect(calls(h, "run")).toHaveLength(7);
	});

	it("gives up on a run that the hub doesn't know any more", async () => {
		const h = await shown();
		await started(h);
		await pass(1_000);
		await fail(h, "run", new ApiClientError("NOT_FOUND"));
		expect(problem()).toContain("it isn't clear how it ended");
		await answered(h, { current: current(2) });
		await pass(60_000);
		expect(h.openCalls()).toEqual([]);
		expect(off(askButton())).toBe(false);
		event(h);
		await answered(h, { current: suggested() });
		expect(problem()).toBeUndefined();
		expect(news()).toBe(IN_EDITOR);
	});
});

describe("the provider of a run", () => {
	const other = provider({ id: id(51), name: "DYTEST other" });

	it("is named beside what is known about the run", async () => {
		const h = await shown();
		h.providers = [other, provider()];
		await started(h);
		expect(facts(LAST)["AI provider"]).toBe("DYTEST one");
		await looked(h, succeeded());
		await answered(h, { current: suggested() });
		expect(facts("About the suggestion in revision 3")["AI provider"]).toBe("DYTEST one");
	});

	it.each([
		["the list can't be read", null],
		["it isn't in the list any more", [other]],
	])("has no name if %s", async (_, providers) => {
		const h = await shown();
		h.providers = providers;
		await started(h);
		await looked(h, failed("REFUSED"));
		expect(facts(LAST)).not.toHaveProperty("AI provider");
		expect(problem()).toContain("refused to write this reply");
	});

	it("can bring help for a failure, which stands beside it until the next attempt", async ({
		onTestFinished,
	}) => {
		const mode = "dytest-mode";
		const release = addAiMode({
			provider: { mode, component: () => null },
			billing: {
				mode,
				label: "DYTEST billing",
				component: () => null,
				failure: ({ instanceId, reason }) => `DYTEST help for ${instanceId} after ${reason}`,
			},
			plugin: { id: "dytest-ai", label: "DYTEST plan", profiles: [] },
		});
		onTestFinished(release);
		const help = `DYTEST help for ${PROVIDER} after QUOTA_EXCEEDED`;
		const h = await shown();
		h.providers = [provider({ pluginId: "dytest-ai" })];
		await started(h);
		expect(panel().textContent).not.toContain("DYTEST help");
		await looked(h, failed("QUOTA_EXCEEDED"));
		expect(panel().textContent).toContain(help);
		press(askButton());
		expect(panel().textContent).not.toContain("DYTEST help");
	});
});

describe("stopping a run", () => {
	it("stops it once and leaves the reply as it was", async () => {
		const h = await shown();
		await started(h);
		const stop = button("Stop the suggestion");
		press(stop);
		press(stop);
		expect(calls(h, "stop").map(({ args }) => args)).toEqual([[RUN]]);
		expect(news()).toBe("Stopping the suggestion.");
		await reply(h, "stop", failed("CANCELLED"));
		expect(news()).toBe("The suggestion was stopped.");
		expect(problem()).toBeUndefined();
		expect(screen.queryByRole("button", { name: "Stop the suggestion" })).toBeNull();
		// The pressed button is gone, but the focus stays in this part of the page.
		expect(document.activeElement?.textContent).toBe("Suggest a reply");
		await pass(60_000);
		expect(h.openCalls()).toEqual([]);
		expect(body().value).toBe("Saved text 2");
	});

	it("shows a suggestion that was finished before the stop arrived", async () => {
		const h = await shown();
		await started(h);
		press(button("Stop the suggestion"));
		await reply(h, "stop", succeeded());
		await answered(h, { current: suggested() });
		expect(news()).toBe(IN_EDITOR);
	});

	it("says when the hub didn't confirm the stop, and can try it again", async () => {
		const h = await shown();
		await started(h);
		press(button("Stop the suggestion"));
		await fail(h, "stop");
		expect(problem()).toContain("Your hub didn't confirm that it stopped.");
		expect(news()).toBe(WRITING);
		press(button("Stop the suggestion"));
		await reply(h, "stop", run());
		expect(problem()).toContain("Your hub didn't confirm that it stopped.");
		await looked(h, failed("CANCELLED"));
		expect(news()).toBe("The suggestion was stopped.");
	});
});

describe("when nothing is started", () => {
	it.each([
		[
			"busy",
			null,
			"Your hub is still busy with another suggestion for this account, so nothing was started for this reply. Ask again in a few minutes.",
		],
		[
			"syncing",
			null,
			"Your hub is fetching this account's mail, so nothing was started. Ask again in a few minutes.",
		],
		["incomplete", null, "too long for a suggestion, or your hub doesn't have all of it yet"],
		["unreadable", null, "Your hub can't read a message of this conversation"],
		["refused", "NOT_CHOSEN", "no AI provider was chosen for this account"],
		["refused", "NOT_ALLOWED", "this account wasn't allowed to use its AI provider"],
		["refused", "DISABLED", "this account's AI provider was turned off"],
		["refused", "MODEL_MISSING", "no model was chosen for this account's AI provider"],
		["refused", "KEY_MISSING", "this account's AI provider had no key"],
		["refused", "PLUGIN_OFF", "Turn it on once under Plugins in the DraftYak desktop app"],
		["refused", "CONSENT_MISSING", "you hadn't agreed that this account's messages may go"],
		["refused", "ACCOUNT_INACTIVE", "this account was paused, disconnected or signed out"],
		[
			"refused",
			"DRAFT_FULL",
			"This reply already has as many suggestions or revisions as your hub keeps for one reply, so nothing was started.",
		],
		["refused", "UNAVAILABLE", "Your hub can't suggest replies at the moment."],
		["refused", "DYTEST_LATER", "for a reason this page doesn't know"],
	])("says why after %s %s and lets the owner ask again", async (outcome, refusal, text) => {
		const h = await shown();
		press(askButton());
		await reply(h, "ask", answer(outcome, { refusal }));
		expect(problem()).toContain(text);
		expect(h.openCalls()).toEqual([]);
		press(askButton());
		expect(problem()).toBeUndefined();
		expect(calls(h, "ask")).toHaveLength(2);
	});

	it.each([
		["NOT_CHOSEN", 1],
		["NOT_ALLOWED", 1],
		["DISABLED", 1],
		["MODEL_MISSING", 1],
		["KEY_MISSING", 1],
		["CONSENT_MISSING", 1],
		["PLUGIN_OFF", 0],
		["ACCOUNT_INACTIVE", 0],
	])("leads to the AI providers after %s, if that helps", async (refusal, count) => {
		const h = await shown();
		h.view.rerender(pane(h, { onOpenProviders: vi.fn() }));
		expect(screen.queryByRole("button", { name: PROVIDERS })).toBeNull();
		press(askButton());
		await reply(h, "ask", answer("refused", { refusal }));
		expect(screen.queryAllByRole("button", { name: PROVIDERS })).toHaveLength(count);
	});

	it.each([
		["conflict", "The reply has a newer revision, so nothing was started."],
		[
			"locked",
			"A send of this reply waits for your approval, is approved or is on its way, so nothing was started.",
		],
	])("reads the reply again after %s", async (outcome, text) => {
		const h = await shown();
		press(askButton());
		await reply(h, "ask", answer(outcome));
		expect(problem()).toContain(text);
		await answered(h, { current: current(3, "Their text", "agent") });
		expect(body().value).toBe("Their text");
	});

	it.each([
		["NOT_FOUND", "This reply or its account is no longer there, so nothing was started.", true],
		["FORBIDDEN", "This device isn't allowed to ask for suggestions.", false],
		["INVALID_REQUEST", "Your hub refused this request, so nothing was started.", true],
		["UNAVAILABLE", "Your hub can't suggest replies at the moment. Ask again later.", false],
		["CLIENT_UNAVAILABLE", "it isn't clear whether it started a suggestion", true],
		["CLIENT_INVALID_RESPONSE", "it isn't clear whether it started a suggestion", true],
	] as const)("names %s in one fixed sentence", async (code, text, reread) => {
		const h = await shown();
		press(askButton());
		await fail(h, "ask", new ApiClientError(code));
		expect(problem()).toContain(text);
		expect(calls(h, "list")).toHaveLength(reread ? 2 : 1);
		if (reread) await answered(h, { current: current(2) });
		expect(problem()).toContain(text);
		expect(off(askButton())).toBe(false);
	});

	it.each([
		["CLIENT_UNAVAILABLE", "it isn't clear whether it started a suggestion", true],
		["UNAVAILABLE", "Your hub can't suggest replies at the moment.", false],
	] as const)("clears up %s once a newer suggestion is here", async (code, text, reread) => {
		const h = await shown({ current: suggested(2, OTHER_RUN) });
		press(askButton());
		await fail(h, "ask", new ApiClientError(code));
		if (reread) await answered(h, { current: suggested(2, OTHER_RUN) });
		expect(problem()).toContain(text);
		expect(news()).toBe("");
		event(h);
		await answered(h, { current: suggested() });
		expect(body().value).toBe("Suggested text 3");
		expect(problem()).toBeUndefined();
		expect(news()).toBe(IN_EDITOR);
	});

	it("clears it up too when the suggestion came before the request was lost", async () => {
		const h = await shown();
		press(askButton());
		event(h);
		await answered(h, { current: suggested() });
		await reply(h, "run", succeeded());
		await fail(h, "ask", new ApiClientError("CLIENT_UNAVAILABLE"));
		expect(problem()).toBeUndefined();
		expect(news()).toBe(IN_EDITOR);
		expect(facts("About the suggestion in revision 3").Model).toBe("dytest-model");
	});

	it("keeps a clear refusal when another device's suggestion comes", async () => {
		const h = await shown();
		press(askButton());
		await reply(h, "ask", answer("refused", { refusal: "NOT_CHOSEN" }));
		event(h);
		await answered(h, { current: suggested(3, OTHER_RUN) });
		expect(body().value).toBe("Suggested text 3");
		expect(problem()).toContain("no AI provider was chosen for this account");
		expect(news()).toBe("");
	});

	it("keeps an error's own words off the screen", async () => {
		const h = await shown();
		press(askButton());
		await fail(h, "ask", new Error("DYTEST private detail"));
		expect(document.body.textContent).not.toContain("DYTEST private detail");
		expect(problem()).toContain("Your hub didn't answer");
	});
});

describe("text that isn't saved", () => {
	async function withUnsavedText(): Promise<Harness> {
		const h = await shown();
		write(body(), "My text");
		expect(why(askButton())).toContain("Your text isn't saved. It stays in the editor");
		await started(h);
		await looked(h, succeeded());
		await answered(h, { current: suggested() });
		return h;
	}

	it("stays in the editor, and the suggestion is offered as the newer revision", async () => {
		const h = await withUnsavedText();
		expect(body().value).toBe("My text");
		expect(news()).toContain(
			"Your own text is still in the editor. Choose above which one to keep.",
		);
		expect(
			screen.getByText(/^Revision 3 \(Automation\) was saved while you were writing/),
		).toBeDefined();
		press(askButton());
		expect(why(askButton())).toContain("Decide first which text to keep, then ask.");
		expect(calls(h, "ask")).toHaveLength(1);
		press(button("Drop my text and use revision 3"));
		expect(body().value).toBe("Suggested text 3");
		expect(news()).toBe(IN_EDITOR);
		expect(off(askButton())).toBe(false);
	});

	it("isn't set against the suggestion once another device saved a newer revision", async () => {
		const h = await withUnsavedText();
		event(h);
		await answered(h, { current: current(4, "Their text", "agent") });
		expect(body().value).toBe("My text");
		expect(button("Drop my text and use revision 4")).toBeDefined();
		expect(news()).toBe("The suggestion is revision 3. The reply has changed since.");
	});

	it("can be saved on top of the suggestion, whose details stay", async () => {
		const h = await withUnsavedText();
		press(button("Save my text on top of revision 3"));
		expect(why(askButton())).toContain("Wait until your text is saved, then ask.");
		await reply(h, "save", { outcome: "saved", current: current(4, "My text") });
		expect(body().value).toBe("My text");
		expect(news()).toBe("The suggestion is revision 3. The reply has changed since.");
		expect(facts("About the suggestion in revision 3").Model).toBe("dytest-model");
	});
});

describe("a second device", () => {
	it("follows the run that is at work already, and can stop it", async () => {
		const h = await shown();
		press(askButton());
		await reply(h, "ask", answer("busy", { run: run({ id: OTHER_RUN, destination: "cloud" }) }));
		expect(news()).toContain("A suggestion was already being written for this reply");
		await pass(1_000);
		expect(calls(h, "run").map(({ args }) => args)).toEqual([[OTHER_RUN]]);
		press(button("Stop the suggestion"));
		expect(calls(h, "stop").map(({ args }) => args)).toEqual([[OTHER_RUN]]);
		await reply(h, "stop", failed("CANCELLED", { id: OTHER_RUN }));
		// The older look is answered late and changes nothing any more.
		await reply(h, "run", run({ id: OTHER_RUN }));
		expect(news()).toBe("The suggestion was stopped.");
	});

	it("shows what is known about a suggestion that another device asked for", async () => {
		const h = await shown();
		event(h);
		await answered(h, { current: suggested(3, OTHER_RUN) });
		expect(body().value).toBe("Suggested text 3");
		await reply(h, "run", succeeded({ id: OTHER_RUN, destination: "cloud-no-train" }));
		expect(facts("About the suggestion in revision 3")["Where it runs"]).toBe("on the internet");
		expect(news()).toBe("");
		event(h);
		await answered(h, { current: suggested(3, OTHER_RUN) });
		expect(calls(h, "run")).toHaveLength(1);
	});

	it("shows a run once when its suggestion is here before the answer that names it", async () => {
		const parts = () =>
			within(panel())
				.getAllByRole("region")
				.map((part) => within(part).getByRole("heading").textContent);
		const h = await shown();
		press(askButton());
		event(h);
		await answered(h, { current: suggested(3, OTHER_RUN) });
		await reply(h, "run", succeeded({ id: OTHER_RUN }));
		await reply(h, "ask", answer("busy", { run: run({ id: OTHER_RUN }) }));
		expect(parts()).toEqual(["About the suggestion in revision 3"]);
		await looked(h, succeeded({ id: OTHER_RUN }));
		expect(parts()).toEqual(["About the suggestion in revision 3"]);
		expect(news()).toBe(IN_EDITOR);
	});

	it("never shows the details of an older suggestion as those of a newer one", async () => {
		const h = await shown({ current: suggested(3) });
		const older = h.waiting("run");
		event(h);
		await answered(h, { current: suggested(4, OTHER_RUN) });
		await act(() => older.answer(succeeded()));
		expect(within(panel()).queryByRole("region")).toBeNull();
		await reply(h, "run", succeeded({ id: OTHER_RUN, draftRev: 4, model: "dytest-new" }));
		expect(facts("About the suggestion in revision 4").Model).toBe("dytest-new");
		event(h);
		await answered(h, { current: suggested(5, id(62)) });
		expect(within(panel()).queryByRole("region")).toBeNull();
	});

	it("keeps the details of the newer suggestion when an older answer comes last", async () => {
		const h = await shown({ current: suggested(3) });
		const older = h.waiting("run");
		event(h);
		await answered(h, { current: suggested(4, OTHER_RUN) });
		const [, newer] = calls(h, "run");
		await act(() => newer?.answer(succeeded({ id: OTHER_RUN, draftRev: 4, model: "dytest-new" })));
		await act(() => older.answer(succeeded()));
		expect(facts("About the suggestion in revision 4").Model).toBe("dytest-new");
	});

	it("asks for those details once in each reading while they can't be read", async () => {
		const h = await shown({ current: suggested(3) });
		await fail(h, "run");
		write(body(), "My text");
		expect(calls(h, "run")).toHaveLength(1);
		event(h);
		await answered(h, { current: suggested(3) });
		await reply(h, "run", succeeded({ draftId: OTHER_DRAFT }));
		expect(within(panel()).queryByRole("region")).toBeNull();
		expect(calls(h, "run")).toHaveLength(2);
	});
});

describe("an earlier suggestion", () => {
	it("keeps its details while a newer one is written and after that one failed", async () => {
		const h = await shown({ current: suggested() });
		await reply(h, "run", succeeded());
		const earlier = facts("About the suggestion in revision 3");
		press(askButton());
		await reply(h, "ask", answer("started", { run: run({ id: OTHER_RUN, model: "dytest-new" }) }));
		expect(facts("About the suggestion in revision 3")).toEqual(earlier);
		expect(facts(LAST).Model).toBe("dytest-new");
		await looked(h, failed("REFUSED", { id: OTHER_RUN, model: "dytest-new" }));
		expect(facts("About the suggestion in revision 3")).toEqual(earlier);
		expect(facts(LAST).Model).toBe("dytest-new");
		expect(body().value).toBe("Suggested text 3");
	});
});

describe("the suggested text", () => {
	const MARK = "This text is a suggestion. Nobody has changed it yet.";
	const marked = () => why(body()) === MARK;

	it("is marked as a suggestion until the owner changes it", async () => {
		const h = await shown();
		expect(document.body.textContent).not.toContain(MARK);
		await started(h);
		await looked(h, succeeded());
		await answered(h, { current: suggested() });
		expect(marked()).toBe(true);
		write(body(), "Suggested text 3, changed");
		expect(document.body.textContent).not.toContain(MARK);
		write(body(), "Suggested text 3");
		expect(marked()).toBe(true);
		write(body(), "My text");
		press(button("Save draft"));
		await reply(h, "save", { outcome: "saved", current: current(4, "My text") });
		expect(document.body.textContent).not.toContain(MARK);
	});

	it("keeps the mark when it is only saved again", async () => {
		const h = await shown({ current: suggested() });
		expect(marked()).toBe(true);
		act(() => void h.controller.saveAgain());
		await reply(h, "save", { outcome: "saved", current: current(4, "Suggested text 3") });
		expect(marked()).toBe(true);
	});

	it("is found again behind the same text that was saved since", async () => {
		const again = (rev: number) => revision(rev, "Suggested text 3");
		const looks = () => calls(h, "history").map(({ args }) => args);
		const h = harness();
		render(pane(h));
		await answered(h, { current: current(5, "Suggested text 3") });
		expect(document.body.textContent).not.toContain(MARK);
		await lookedBack(h, again(4), again(5));
		await lookedBack(h, suggested().revision, again(4));
		expect(looks()).toEqual([
			[DRAFT, 3],
			[DRAFT, 2],
		]);
		expect(marked()).toBe(true);
		await reply(h, "run", succeeded());
		expect(facts("About the suggestion in revision 3").Model).toBe("dytest-model");
		event(h);
		await answered(h, { current: current(7, "Suggested text 3") });
		expect(document.body.textContent).not.toContain(MARK);
		await lookedBack(h, again(6), again(7));
		await lookedBack(h, again(5), again(6));
		await lookedBack(h, again(4), again(5));
		await lookedBack(h, suggested().revision, again(4));
		expect(marked()).toBe(true);
	});

	it.each([
		["the suggestion itself", suggested().revision],
		["another text of the owner's", revision(3, "Another text")],
	])("isn't looked for behind %s if the text is another one", async (_what, before) => {
		const h = harness();
		render(pane(h));
		await answered(h, { current: current(4, "My text") });
		await lookedBack(h, before, revision(4, "My text"));
		event(h);
		await answered(h, { current: current(4, "My text") });
		expect(calls(h, "history")).toHaveLength(1);
		expect(document.body.textContent).not.toContain(MARK);
	});

	it("isn't looked for again and again when that fails", async () => {
		const h = harness();
		render(pane(h));
		await answered(h, { current: current(4, "Suggested text 3") });
		await fail(h, "history");
		event(h);
		await answered(h, { current: current(4, "Suggested text 3") });
		expect(calls(h, "history")).toHaveLength(1);
		press(button("Show older revisions"));
		await lookedBack(h, revision(1), revision(2), suggested().revision, revision(4));
		expect(marked()).toBe(true);
	});

	it("isn't marked while the owner's own text is in the editor, or after it was sent", async () => {
		const h = await shown();
		write(body(), "My text");
		event(h);
		await answered(h, { current: suggested() });
		expect(document.body.textContent).not.toContain(MARK);
		press(button("Drop my text and use revision 3"));
		expect(marked()).toBe(true);
		event(h);
		const { draft, revision } = suggested();
		await answered(h, { current: { draft: { ...draft, state: "sent" }, revision } });
		expect(document.body.textContent).not.toContain(MARK);
	});
});

describe("when no suggestion can be asked for", () => {
	it("waits for an approved send, a save and an instruction that fits", async () => {
		const h = await shown({ current: current(2), items: [proposal(70, "APPROVED", { rev: 2 })] });
		press(askButton());
		expect(why(askButton())).toContain("An approved send holds this reply");
		event(h);
		await answered(h, { current: current(2) });
		write(words(), "x".repeat(8_001));
		press(askButton());
		expect(why(words())).toContain("Shorten it, then ask.");
		expect(words().getAttribute("aria-invalid")).toBe("true");
		expect(calls(h, "ask")).toEqual([]);
		write(words(), "\u00e9".repeat(4_001));
		expect(words().getAttribute("aria-invalid")).toBe("true");
		// The hub counts the bytes of the normalized text.
		for (const text of ["x".repeat(8_000), "e\u0301".repeat(4_000)]) {
			write(words(), text);
			expect(words().getAttribute("aria-invalid")).toBeNull();
		}
		press(askButton());
		expect(calls(h, "ask")).toHaveLength(1);
	});

	const waits = {
		current: current(2),
		items: [proposal(70, "PENDING_APPROVAL", { rev: 2 })],
	};
	const WAITS =
		"A send of this reply waits for your approval, so your hub can't write a suggestion now. If you change the reply and save it, that send is withdrawn, and then you can ask.";

	it("waits while a send waits for the approval, until a change of the reply withdraws it", async () => {
		const h = await shown(waits);
		expect(why(askButton())).toBe(WAITS);
		press(askButton());
		expect(off(askButton())).toBe(true);
		write(body(), "My text");
		expect(why(askButton())).toBe(WAITS);
		press(button("Save draft"));
		await reply(h, "save", { outcome: "saved", current: current(3, "My text") });
		expect(why(askButton())).toBe("");
		press(askButton());
		expect(calls(h, "ask").map(({ args }) => args)).toMatchObject([[{ expectedRev: 3 }]]);
	});

	it("says so too if only the hub knew that a send waits", async () => {
		const h = await shown();
		press(askButton());
		await reply(h, "ask", answer("locked"));
		expect(problem()).toBe(
			"A send of this reply waits for your approval, is approved or is on its way, so nothing was started.",
		);
		expect(document.body.textContent).not.toContain("An approved send");
		await answered(h, waits);
		expect(why(askButton())).toContain(WAITS);
		expect(off(askButton())).toBe(true);
	});

	it("only asks for the revision and the draft on the screen", async () => {
		const h = await shown();
		await h.suggestions().ask(DRAFT, 1);
		await h.suggestions().ask(OTHER_DRAFT, 2);
		h.suggestions().type(OTHER_DRAFT, "DYTEST");
		await h.suggestions().stop(DRAFT);
		expect(h.openCalls()).toEqual([]);
		expect(h.suggestions().get(OTHER_DRAFT).instruction).toBe("");
	});

	it("isn't offered for a chat", async () => {
		const { draft, revision } = current(2);
		const content = {
			channel: "chat",
			body: "Chat text",
			threadTs: null,
			broadcast: false,
		} as const;
		const h = await shown({ current: { draft, revision: { ...revision, content } } });
		expect(body().value).toBe("Chat text");
		expect(screen.queryByRole("region", { name: "Suggest a reply" })).toBeNull();
		await h.suggestions().ask(DRAFT, 2);
		expect(h.openCalls()).toEqual([]);
	});

	it("isn't offered any more once the reply was sent", async () => {
		const h = await shown();
		event(h);
		await answered(h, { current: current(4, undefined, undefined, { state: "sent" }) });
		expect(screen.getByText("This draft is sent and accepts no new revisions.")).toBeDefined();
		expect(screen.queryByRole("region", { name: "Suggest a reply" })).toBeNull();
		await h.suggestions().ask(DRAFT, 4);
		expect(h.openCalls()).toEqual([]);
	});

	it("isn't told how the request went once the reply was sent", async () => {
		const h = await shown();
		await started(h);
		await looked(h, succeeded());
		await answered(h, { current: suggested() });
		expect(news()).toBe(IN_EDITOR);
		event(h);
		const { draft, revision } = suggested();
		await answered(h, { current: { draft: { ...draft, state: "sent" }, revision } });
		expect(news()).toBe("");
		expect(facts("About the suggestion in revision 3").Model).toBe("dytest-model");
	});

	it("still shows what is known about the suggestion of a reply that was sent", async () => {
		const h = await shown({ current: suggested() });
		await reply(h, "run", succeeded());
		event(h);
		const { draft, revision } = suggested();
		await answered(h, { current: { draft: { ...draft, state: "sent" }, revision } });
		expect(within(panel()).queryByRole("button")).toBeNull();
		expect(facts("About the suggestion in revision 3").Model).toBe("dytest-model");
	});
});

describe("other conversations", () => {
	const other: HubState = {
		current: current(1, "Other text", "owner", {
			id: OTHER_DRAFT,
			conversationId: OTHER_CONVERSATION,
		}),
	};

	it("have words of their own, and a run that ends meanwhile is told on the way back", async () => {
		const h = await shown();
		await started(h);
		h.view.rerender(pane(h, { conversationId: OTHER_CONVERSATION }));
		await answered(h, other);
		expect(news()).toBe("");
		expect(off(askButton())).toBe(false);
		write(words(), "Only here");
		await looked(h, failed("REFUSED"));
		expect(problem()).toBeUndefined();
		h.view.rerender(pane(h));
		await answered(h, { current: current(2) });
		expect(words().value).toBe("");
		expect(problem()).toContain("refused to write this reply");
		h.view.rerender(pane(h, { conversationId: OTHER_CONVERSATION }));
		await answered(h, other);
		expect(words().value).toBe("Only here");
		h.view.rerender(pane(h));
		await answered(h, { current: current(2) });
		// It was seen, so nothing is kept of it.
		expect(problem()).toBeUndefined();
	});
});

describe("what the model wrote", () => {
	it("is shown as text only", async () => {
		const h = await shown({ current: suggested() });
		const text = `${MARKUP}\nsecond line`;
		await reply(h, "run", succeeded({ ownerNotes: text, questions: [MARKUP, MARKUP] }));
		expect(facts("About the suggestion in revision 3")).toMatchObject({
			"What the model tells you": text,
			"What the model couldn't know": `${MARKUP} | ${MARKUP}`,
		});
		expect(panel().querySelector("img, a")).toBeNull();
		expect(within(panel()).queryByRole("button", { name: "Send" })).toBeNull();
	});

	it.each([
		[2, 40, `2 messages ${LEFT_OUT} | 40 characters of long messages`],
		[1, 0, `1 message ${LEFT_OUT}`],
		[0, 1, "1 character of a long message"],
	])("tells what of a long conversation it wasn't shown", async (omitted, truncated, text) => {
		const h = await shown({ current: suggested() });
		const left = { omittedMessages: omitted, truncatedCharacters: truncated };
		await reply(h, "run", succeeded(left));
		expect(facts("About the suggestion in revision 3")).toMatchObject({
			"What the model wasn't shown": text,
		});
	});

	it("leaves out empty notes", async () => {
		const h = await shown({ current: suggested() });
		await reply(h, "run", succeeded({ ownerNotes: " \n", questions: [] }));
		expect(Object.keys(facts("About the suggestion in revision 3"))).toEqual([
			"Model",
			"Where it runs",
			"Tokens",
		]);
	});
});

describe("closing the page", () => {
	it("ends the open calls and starts nothing afterwards", async () => {
		const h = await shown();
		await started(h);
		await pass(1_000);
		const look = h.waiting("run");
		const closing = h.suggestions().close();
		expect(look.signal.aborted).toBe(true);
		await act(() => look.fail());
		await closing;
		await pass(60_000);
		await h.suggestions().ask(DRAFT, 2);
		expect(h.openCalls()).toEqual([]);
		expect(h.suggestions().get(DRAFT)).toMatchObject({ attempt: null, written: null });
	});

	it("doesn't wait for the next look at a run", async () => {
		const h = await shown();
		await started(h);
		await h.suggestions().close();
		await pass(60_000);
		expect(calls(h, "run")).toEqual([]);
	});
});

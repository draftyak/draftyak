// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSnapshot } from "../../src/desktop/desktop-controller.ts";
import { createEventSession } from "../../src/platform/event-session.ts";
import {
	accountPage,
	closeDesktopFixtures,
	type DesktopFixture,
	desktopFixture,
	gmailFlow,
	id,
	mailbox,
	mailboxPage,
	mailRecord,
	reply,
	status,
	without,
} from "../desktop/desktop-fixtures.ts";

const START = { mode: "full", disclosureVersion: 1, historyLimitDays: 30 } as const;
const READING = ["status", "getGmailFlow", "pageAccounts", "pageMailboxes"];
const cancelled = gmailFlow({ phase: "failed", reason: "cancelled" });
const review = gmailFlow({ phase: "review", address: "dytest@example.invalid" });

async function settled(input: DesktopFixture): Promise<DesktopSnapshot> {
	const { controller } = input;
	await vi.waitFor(() => {
		expect(controller.getSnapshot().status).toMatch(/ready|failed/);
		expect(controller.getSnapshot().signIn.sending).toBeNull();
	});
	return controller.getSnapshot();
}
async function accounts(change: (input: DesktopFixture) => void = () => {}): Promise<{
	readonly input: DesktopFixture;
	readonly shown: DesktopSnapshot;
}> {
	const input = desktopFixture();
	change(input);
	input.controller.show("accounts");
	const shown = await settled(input);
	return { input, shown };
}
const refetch = (input: DesktopFixture): Promise<void> =>
	input.controller.refetch(new AbortController().signal);

afterEach(async () => {
	vi.useRealTimers();
	await closeDesktopFixtures();
});

describe("reading accounts and the sign-in", () => {
	it("asks for the newest sign-in, then for the accounts and how current their mail is", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		expect(input.asked()).toEqual(READING);
		expect(shown).toMatchObject({
			status: "ready",
			view: { screen: "accounts", page: accountPage([mailbox(50)]), flow: gmailFlow() },
			signIn: { started: null, seen: id(60), cancelled: null },
		});
	});

	it("never asks about sign-ins for a device that may not change settings", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.status = without("admin");
			answers.getGmailFlow = gmailFlow();
		});
		expect(input.asked()).toEqual(["status", "pageAccounts", "pageMailboxes"]);
		expect(shown.view).toMatchObject({ flow: null });
		shown.startSignIn(START);
		await refetch(input);
		expect(input.asked()).toEqual(["status", "pageAccounts", "pageMailboxes"]);
	});

	it.each([
		["an answer outside its contract", { ...gmailFlow(), phase: "approved" }, "INVALID_DATA"],
		["a locked hub", 503, "UNAVAILABLE"],
		["no answer", undefined, "UNREACHABLE"],
	])("shows neither accounts nor steps after %s", async (_name, answer, failure) => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = answer;
		});
		expect(shown).toMatchObject({ status: "failed", view: null, failure });
		input.answers.getGmailFlow = 404;
		shown.reload();
		expect((await settled(input)).view).toMatchObject({ flow: null });
	});

	it("moves through more than one page of accounts by the last id shown", async () => {
		const { input, shown } = await accounts(({ bridge }) => {
			const answer = bridge.answer;
			bridge.answer = (call, signal) =>
				call.operation === "pageAccounts"
					? reply(
							call.id === null ? accountPage([mailbox(50)], id(50)) : accountPage([mailbox(51)]),
						)
					: answer(call, signal);
		});
		expect(shown).toMatchObject({ pageNumber: 1, canNext: true, canPrevious: false });
		shown.nextPage();
		const next = await settled(input);
		expect(next).toMatchObject({ pageNumber: 2, canNext: false, canPrevious: true });
		expect(next.view).toMatchObject({ page: accountPage([mailbox(51)]) });
		const asked = input.bridge.calls.filter(({ call }) => call.operation === "pageAccounts");
		expect(asked.map(({ call }) => call.id)).toEqual([null, id(50)]);
	});

	it("asks how current the mail is until it knows so for every account shown", async () => {
		const numbers = Array.from({ length: 100 }, (_, at) => 100 + at);
		const { input, shown } = await accounts(({ bridge }) => {
			const answer = bridge.answer;
			bridge.answer = (call, signal) => {
				const after = call.id === null ? 99 : Number(call.id);
				if (call.operation === "pageAccounts")
					return reply(
						after === 99
							? accountPage(
									numbers.map((number) => mailbox(number)),
									id(199),
								)
							: accountPage([mailbox(200)]),
					);
				if (call.operation !== "pageMailboxes") return answer(call, signal);
				const next = Array.from({ length: Math.min(50, 200 - after) }, (_, at) => after + 1 + at);
				return reply(
					mailboxPage(
						next.map((number) => mailRecord(number)),
						after < 150 ? id(after + 50) : null,
					),
				);
			};
		});
		const mailboxes = (): readonly { readonly accountId: string }[] | null => {
			const { view } = input.controller.getSnapshot();
			return view?.screen === "accounts" ? view.mailboxes : null;
		};
		expect(mailboxes()?.map(({ accountId }) => accountId)).toEqual(numbers.map(id));
		shown.nextPage();
		await settled(input);
		expect(mailboxes()?.map(({ accountId }) => accountId)).toEqual([id(200)]);
		const asked = input.bridge.calls.filter(({ call }) => call.operation === "pageMailboxes");
		expect(asked.map(({ call }) => call.id)).toEqual([null, id(149), id(199)]);
	});

	it.each([
		["no answer", undefined],
		["a locked hub", 503],
		["an answer outside its contract", { mailboxes: [], nextId: id(50) }],
	])("shows the accounts also after %s about their mail", async (_name, answer) => {
		const { shown } = await accounts(({ answers }) => {
			answers.pageMailboxes = answer;
		});
		expect(shown).toMatchObject({
			status: "ready",
			view: { page: accountPage([mailbox(50)]), mailboxes: null },
		});
	});

	it("comes to an end with a hub whose list never does", async () => {
		const { input } = await accounts(({ answers }) => {
			answers.pageAccounts = accountPage([mailbox(50), mailbox(51), mailbox(52)]);
			answers.pageMailboxes = mailboxPage([mailRecord(50)], id(50));
		});
		expect(input.asked().filter((operation) => operation === "pageMailboxes")).toHaveLength(3);
	});

	it("reads an open page again every five minutes, so that none shows an old state", async () => {
		vi.useFakeTimers();
		const { input } = await accounts();
		input.asked();
		const syncedAt = Date.now() - 3_600_000;
		input.answers.pageMailboxes = mailboxPage([mailRecord(50, { syncedAt })]);
		await vi.advanceTimersByTimeAsync(299_000);
		expect(input.asked()).toEqual([]);
		for (const pause of [1_000, 300_000]) {
			await vi.advanceTimersByTimeAsync(pause);
			expect(input.asked()).toEqual(READING);
		}
		expect(input.controller.getSnapshot().view).toMatchObject({ mailboxes: [{ syncedAt }] });
		input.controller.show("audit");
		await settled(input);
		input.asked();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(input.asked()).toEqual([]);
	});

	it("reads once more for one accounts event", async () => {
		const { input } = await accounts();
		vi.useFakeTimers();
		const session = createEventSession({
			platform: input.platform,
			refetch: input.controller.refetch,
		});
		session.start();
		input.bridge.streams[0]?.send({ type: "ready", cursor: "1" });
		await vi.advanceTimersByTimeAsync(0);
		input.asked();
		input.answers.getGmailFlow = cancelled;
		input.bridge.streams[0]?.send({
			type: "event",
			cursor: "2",
			kind: "accounts.changed",
			ids: [id(61)],
		});
		await vi.advanceTimersByTimeAsync(5000);
		expect(input.asked()).toEqual(READING);
		expect(input.controller.getSnapshot().view).toMatchObject({ flow: cancelled });
		await session.close();
	});

	it("follows a sign-in without an event until nothing about it can change", async () => {
		vi.useFakeTimers();
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		input.asked();
		const ended = gmailFlow({ phase: "failed", reason: "expired", cleanup: "pending" });
		const ending = gmailFlow({ phase: "failed" });
		for (const flow of [review, ending, ended, { ...ended, cleanup: "revoked" }]) {
			input.answers.getGmailFlow = flow;
			await vi.advanceTimersByTimeAsync(2000);
			expect(input.asked()).toEqual(READING);
			expect(input.controller.getSnapshot()).toMatchObject({ status: "ready", view: { flow } });
		}
		await vi.advanceTimersByTimeAsync(60_000);
		expect(input.asked()).toEqual([]);
	});

	it.each([
		["its reason", { reason: null }],
		["the end of its permission", { reason: "expired", cleanup: "pending" }],
	] as const)("waits a minute for %s, and takes it also later", async (_name, unfinished) => {
		vi.useFakeTimers();
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ phase: "failed", ...unfinished });
		});
		const stalled = (): string | null => input.controller.getSnapshot().signIn.stalled;
		await vi.advanceTimersByTimeAsync(58_000);
		expect(stalled()).toBeNull();
		await vi.advanceTimersByTimeAsync(2000);
		expect(stalled()).toBe(id(60));
		input.asked();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(input.asked()).toEqual([]);
		input.answers.getGmailFlow = gmailFlow({ phase: "failed", reason: "expired" });
		await refetch(input);
		expect(stalled()).toBeNull();
		input.answers.getGmailFlow = gmailFlow({ id: id(62), phase: "failed", ...unfinished });
		await refetch(input);
		expect(stalled()).toBeNull();
	});

	it("goes on following a sign-in after a reading that the hub did not answer", async () => {
		vi.useFakeTimers();
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		for (const answer of [503, undefined]) {
			input.answers.getGmailFlow = answer;
			await vi.advanceTimersByTimeAsync(2000);
			expect(input.controller.getSnapshot()).toMatchObject({ status: "failed", view: null });
		}
		input.answers.getGmailFlow = review;
		await vi.advanceTimersByTimeAsync(2000);
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "ready",
			view: { flow: review },
		});
		input.answers.getGmailFlow = { ...review, phase: "approved" };
		await vi.advanceTimersByTimeAsync(2000);
		expect(input.controller.getSnapshot().failure).toBe("INVALID_DATA");
		input.asked();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(input.asked()).toEqual([]);
	});

	it("no longer follows a success once its mailbox is not connected", async () => {
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		const seen = async (page: unknown): Promise<string | null> => {
			input.answers.getGmailFlow = gmailFlow();
			await refetch(input);
			expect(input.controller.getSnapshot().signIn.seen).toBe(id(60));
			input.answers.getGmailFlow = gmailFlow({ phase: "connected" });
			input.answers.pageAccounts = page;
			await refetch(input);
			return input.controller.getSnapshot().signIn.seen;
		};
		expect(await seen(accountPage([mailbox(50), mailbox(61)]))).toBe(id(60));
		// The mailbox may be on the next page.
		expect(await seen(accountPage([mailbox(50)], id(50)))).toBe(id(60));
		expect(await seen(accountPage([mailbox(50)]))).toBeNull();
		expect(await seen(accountPage([mailbox(61, { status: "disconnecting" })]))).toBeNull();
	});

	it.each([
		["the screen changes", ({ controller }: DesktopFixture) => controller.show("audit")],
		["the app hides it", ({ controller }: DesktopFixture) => controller.hide()],
		[
			"an answer fails its checks",
			({ answers, controller }: DesktopFixture) => {
				answers.cancelGmailFlow = { ...gmailFlow(), phase: "approved" };
				controller.getSnapshot().cancelSignIn();
			},
		],
	])("stops following a sign-in when %s", async (_name, act) => {
		vi.useFakeTimers();
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		input.asked();
		act(input);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(input.asked()).not.toContain("getGmailFlow");
	});
});

describe("starting and cancelling a sign-in", () => {
	it("rechecks the rights, sends the choices once and then reads again", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.startGmailFlow = gmailFlow();
		});
		input.asked();
		input.answers.getGmailFlow = gmailFlow({ phase: "ready" });
		shown.startSignIn(START);
		shown.startSignIn(START);
		expect(input.controller.getSnapshot().signIn.sending).toBe("start");
		input.controller.getSnapshot().startSignIn(START);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().view).toMatchObject({ flow: { phase: "ready" } }),
		);
		await settled(input);
		expect(input.asked()).toEqual(["status", "startGmailFlow", ...READING]);
		expect(input.controller.getSnapshot().signIn).toEqual({
			sending: null,
			refusal: null,
			started: id(60),
			seen: id(60),
			cancelled: null,
			stalled: null,
		});
	});

	it("shows the sign-in the hub started before it reads again", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.startGmailFlow = gmailFlow();
		});
		const release = input.hold("pageAccounts");
		shown.startSignIn(START);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().view).toMatchObject({ flow: gmailFlow() }),
		);
		release();
		await settled(input);
	});

	it.each([
		["UNAVAILABLE", 503],
		["UNREACHABLE", undefined],
	] as const)(
		"follows the sign-in it started after a reading that is %s",
		async (failure, answer) => {
			vi.useFakeTimers();
			const { input, shown } = await accounts(({ answers }) => {
				answers.startGmailFlow = gmailFlow();
			});
			input.answers.getGmailFlow = answer;
			shown.startSignIn(START);
			await vi.advanceTimersByTimeAsync(0);
			expect(input.controller.getSnapshot()).toMatchObject({
				failure,
				signIn: { started: id(60) },
			});
			input.answers.getGmailFlow = review;
			await vi.advanceTimersByTimeAsync(2000);
			expect(input.controller.getSnapshot()).toMatchObject({
				status: "ready",
				view: { flow: review },
			});
		},
	);

	it("never lets an older read replace the sign-in that was just started", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.startGmailFlow = gmailFlow();
		});
		const release = input.hold("getGmailFlow");
		const older = refetch(input);
		await vi.waitFor(() => expect(input.asked()).toContain("getGmailFlow"));
		input.controller.getSnapshot().startSignIn(START);
		expect(shown.view).toMatchObject({ flow: null });
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().view).toMatchObject({ flow: gmailFlow() }),
		);
		input.answers.getGmailFlow = gmailFlow({ phase: "awaiting-google" });
		const flows: unknown[] = [];
		input.controller.subscribe(() => {
			const { view } = input.controller.getSnapshot();
			flows.push(view?.screen === "accounts" ? view.flow?.phase : view);
		});
		release();
		await older;
		expect(flows.at(-1)).toBe("awaiting-google");
		expect(flows).not.toContain(undefined);
	});

	it.each([
		["a refusal", 403, "FORBIDDEN"],
		["choices the hub does not take", 400, "INVALID_REQUEST"],
		["an account that is gone", 404, "NOT_FOUND"],
		["another sign-in or a locked hub", 503, "UNAVAILABLE"],
		["no answer", undefined, "UNREACHABLE"],
	])("says why nothing started after %s, and reads again", async (_name, answer, code) => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.startGmailFlow = answer;
		});
		input.asked();
		shown.startSignIn(START);
		await vi.waitFor(() => expect(input.controller.getSnapshot().signIn.refusal).not.toBeNull());
		const refused = await settled(input);
		expect(refused.signIn).toMatchObject({ refusal: { action: "start", code }, started: null });
		await vi.waitFor(() =>
			expect(input.bridge.calls.slice(-4).map(({ call }) => call.operation)).toEqual(READING),
		);
		input.controller.getSnapshot().reload();
		expect((await settled(input)).signIn.refusal).toBeNull();
	});

	it.each([
		["a start", "startGmailFlow", 404, "startSignIn"],
		["a cancellation", "cancelGmailFlow", gmailFlow(), "cancelSignIn"],
	] as const)("shows no step after a wrong answer to %s", async (_name, operation, flow, act) => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = flow;
			answers[operation] = { ...gmailFlow(), phase: "approved" };
		});
		input.asked();
		shown[act](START);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot()).toMatchObject({
				status: "failed",
				view: null,
				failure: "INVALID_DATA",
				signIn: { sending: null, refusal: { code: "INVALID_RESPONSE" } },
			}),
		);
		expect(input.asked()).toEqual(["status", operation]);
	});

	it("starts nothing once the rights behind the shown choices changed", async () => {
		const { input, shown } = await accounts();
		input.asked();
		input.answers.status = { ...status, epoch: 5 };
		shown.startSignIn(START);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().signIn.refusal).toEqual({
				action: "start",
				code: "STALE",
			}),
		);
		await settled(input);
		expect(input.asked()).not.toContain("startGmailFlow");
	});

	it("cancels the sign-in that is shown, by its id, and only while it runs", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = review;
			answers.cancelGmailFlow = cancelled;
		});
		input.answers.getGmailFlow = cancelled;
		shown.cancelSignIn();
		await vi.waitFor(() => expect(input.controller.getSnapshot().signIn.cancelled).toBe(id(60)));
		const ended = await settled(input);
		expect(ended.view).toMatchObject({ flow: cancelled });
		const sent = input.bridge.calls.filter(({ call }) => call.operation === "cancelGmailFlow");
		expect(sent.map(({ call }) => [call.id, call.body])).toEqual([[id(60), null]]);
		ended.cancelSignIn();
		expect(input.controller.getSnapshot().signIn.sending).toBeNull();
	});

	it.each([
		["recognizes its own sign-in", gmailFlow(), { started: id(60), refusal: null }],
		[
			"takes no other sign-in for its own",
			gmailFlow({ mode: "read_only" }),
			{ started: null, refusal: { action: "start", code: "UNREACHABLE" } },
		],
	])("%s after the answer to a start was lost", async (_name, flow, signIn) => {
		const { input, shown } = await accounts();
		input.answers.getGmailFlow = flow;
		shown.startSignIn(START);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().signIn).toMatchObject({ seen: id(60), ...signIn }),
		);
	});

	it.each([
		["still runs", gmailFlow()],
		["already failed", gmailFlow({ phase: "failed", reason: "denied" })],
	])(
		"recognizes its own sign-in that an event showed before the answer was lost and that %s",
		async (_name, last) => {
			const { input, shown } = await accounts();
			const release = input.hold("startGmailFlow");
			shown.startSignIn(START);
			await vi.waitFor(() => expect(input.asked()).toContain("startGmailFlow"));
			input.answers.getGmailFlow = gmailFlow();
			await refetch(input);
			expect(input.controller.getSnapshot().signIn).toMatchObject({ seen: id(60), started: null });
			input.answers.getGmailFlow = last;
			release();
			await vi.waitFor(() =>
				expect(input.controller.getSnapshot().signIn).toMatchObject({
					sending: null,
					refusal: null,
					started: id(60),
				}),
			);
		},
	);

	it("shows nothing of a reading that a wrong answer overtook", async () => {
		const { input } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
			answers.cancelGmailFlow = { ...gmailFlow(), phase: "approved" };
		});
		input.controller.getSnapshot().cancelSignIn();
		const release = input.hold("getGmailFlow");
		const older = refetch(input).catch(() => {});
		await vi.waitFor(() => expect(input.controller.getSnapshot().failure).toBe("INVALID_DATA"));
		release();
		await older;
		expect(input.controller.getSnapshot()).toMatchObject({ status: "failed", view: null });
	});

	it("takes nothing for its own after a start that was never sent", async () => {
		const { input, shown } = await accounts();
		input.asked();
		input.answers.status = undefined;
		shown.startSignIn(START);
		await vi.waitFor(() => expect(input.controller.getSnapshot().failure).toBe("UNREACHABLE"));
		expect(input.asked()).not.toContain("startGmailFlow");
		input.answers.status = status;
		input.answers.getGmailFlow = gmailFlow();
		input.controller.getSnapshot().reload();
		expect((await settled(input)).signIn).toMatchObject({ seen: id(60), started: null });
	});

	it("knows a cancellation as its own even when the answer to it was lost", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow();
		});
		input.answers.getGmailFlow = cancelled;
		shown.cancelSignIn();
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot()).toMatchObject({
				view: { flow: cancelled },
				signIn: { cancelled: id(60), refusal: { action: "cancel", code: "UNREACHABLE" } },
			}),
		);
	});

	it.each([
		["a start", "startGmailFlow", 404, "startSignIn", { refusal: null, started: id(60) }],
		[
			"a cancellation",
			"cancelGmailFlow",
			gmailFlow(),
			"cancelSignIn",
			{ refusal: { action: "cancel", code: "UNREACHABLE" }, cancelled: id(60) },
		],
	] as const)(
		"waits a minute for the answer to %s, then reads what became of it",
		async (_name, operation, before, act, signIn) => {
			vi.useFakeTimers();
			const { input, shown } = await accounts(({ answers }) => {
				answers.getGmailFlow = before;
			});
			const release = input.hold(operation);
			shown[act](START);
			const after = act === "startSignIn" ? gmailFlow() : cancelled;
			input.answers.getGmailFlow = after;
			await vi.advanceTimersByTimeAsync(59_000);
			expect(input.controller.getSnapshot().signIn.sending).not.toBeNull();
			await vi.advanceTimersByTimeAsync(1000);
			expect(input.controller.getSnapshot()).toMatchObject({
				status: "ready",
				view: { flow: after },
				signIn: { sending: null, ...signIn },
			});
			release();
		},
	);

	it("sends nothing any more when the recheck of the rights took too long", async () => {
		vi.useFakeTimers();
		const { input, shown } = await accounts();
		input.asked();
		const release = input.hold("status");
		shown.startSignIn(START);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(input.controller.getSnapshot().signIn).toMatchObject({
			sending: null,
			refusal: { action: "start", code: "UNREACHABLE" },
		});
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(input.asked()).toEqual(["status", ...READING]);
	});

	it("aborts a call that took too long when it closes, and joins it", async () => {
		vi.useFakeTimers();
		const { input, shown } = await accounts();
		const release = input.hold("startGmailFlow");
		shown.startSignIn(START);
		await vi.advanceTimersByTimeAsync(60_000);
		const sent = input.bridge.calls.find(({ call }) => call.operation === "startGmailFlow");
		expect(sent?.signal.aborted).toBe(false);
		let closed = false;
		const closing = input.controller.close().then(() => {
			closed = true;
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sent?.signal.aborted).toBe(true);
		expect(closed).toBe(false);
		release();
		await closing;
	});

	it("keeps a start that ends on another screen, and joins it when it closes", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.startGmailFlow = gmailFlow();
		});
		const release = input.hold("startGmailFlow");
		shown.startSignIn(START);
		await vi.waitFor(() => expect(input.asked()).toContain("startGmailFlow"));
		input.controller.show("audit");
		await vi.waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		release();
		await vi.waitFor(() => expect(input.controller.getSnapshot().signIn.started).toBe(id(60)));
		expect(input.controller.getSnapshot().view).toMatchObject({ screen: "audit" });

		const last = input.hold("startGmailFlow");
		input.controller.show("accounts");
		(await settled(input)).startSignIn(START);
		await vi.waitFor(() => expect(input.asked()).toContain("startGmailFlow"));
		let closed = false;
		const closing = input.controller.close().then(() => {
			closed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(closed).toBe(false);
		expect(input.bridge.calls.at(-1)?.signal.aborted).toBe(true);
		last();
		await closing;
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "closed",
			signIn: { started: null, sending: null },
		});
	});
});

describe("reviews of accounts", () => {
	it("names one account: the one that signed in, or the one to disconnect", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = review;
		});
		shown.openReview(id(60));
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().review).toMatchObject({ status: "opened" }),
		);
		input.controller.getSnapshot().openReview(id(50));
		await vi.waitFor(() => expect(input.bridge.reviews).toHaveLength(2));
		expect(input.bridge.reviews).toEqual([
			{ kind: "account.connect", ids: [id(61)] },
			{ kind: "account.disconnect", ids: [id(50)] },
		]);
	});

	it("offers none before Google agreed, for a chat account or one that is being removed", async () => {
		const { address: _, ...shared } = mailbox(51);
		const chat = {
			...shared,
			channel: "chat",
			teamId: "T0DYTEST",
			selfUserId: "U0DYTEST",
		} as const;
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = gmailFlow({ phase: "exchanging" });
			answers.pageAccounts = accountPage([chat, mailbox(52, { status: "disconnecting" })]);
		});
		for (const row of [id(60), id(61), id(51), id(52), id(99)]) shown.openReview(row);
		await refetch(input);
		expect(input.bridge.reviews).toEqual([]);
	});

	it("opens nothing for a sign-in whose end was shown during the check", async () => {
		const { input, shown } = await accounts(({ answers }) => {
			answers.getGmailFlow = review;
		});
		const { answer } = input.bridge;
		const release = input.hold("status");
		input.asked();
		shown.openReview(id(60));
		await vi.waitFor(() => expect(input.asked()).toEqual(["status"]));
		// Only the check waits, not the next reading.
		input.bridge.answer = answer;
		input.answers.getGmailFlow = cancelled;
		await refetch(input);
		expect(input.controller.getSnapshot()).toMatchObject({
			view: { flow: cancelled },
			review: { rowId: id(60), status: "checking" },
		});
		release();
		await vi.waitFor(() => expect(input.controller.getSnapshot().review?.status).toBe("STALE"));
		expect(input.bridge.reviews).toEqual([]);
	});
});

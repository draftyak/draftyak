import { runInNewContext } from "node:vm";
import type { SendReview } from "@draftyak/protocol/device-api";
import { OutboxItem, StateReason } from "@draftyak/protocol/entities/outbox";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalQueue, type MissingReview } from "../../src/approvals/ApprovalQueue.tsx";
import { approvalsHarness, closeApprovals } from "./approvals-fixture.ts";

const ITEM = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const DRAFT = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const USER = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const OTHER = "01ARZ3NDEKTSV4RRFFQ69G5FAZ";

function item(): OutboxItem {
	return OutboxItem.parse({
		id: ITEM,
		accountId: ACCOUNT,
		draftId: DRAFT,
		rev: 2,
		proposedBy: { kind: "owner", id: USER },
		contentHash: "a".repeat(64),
		flagsHash: "b".repeat(64),
		notBefore: 100,
		deliverBy: 200,
		requiredApprovals: 2,
		createdAt: 1,
		updatedAt: 2,
		state: "PENDING_APPROVAL",
		stateReason: null,
	});
}

function review(): SendReview {
	return {
		id: ITEM,
		snapshot: {
			v: 1,
			hub: "c".repeat(64),
			epoch: 1,
			outbox: ITEM,
			account: ACCOUNT,
			conversation: null,
			kind: "email",
			email: {
				from: "owner@example.invalid",
				to: ["recipient@example.invalid"],
				cc: [],
				bcc: [],
				subject: "Frozen subject",
				references: [],
			},
			body: { text: "Frozen proposal body", footer: "Frozen footer" },
			attachments: [
				{ filename: "note.txt", contentType: "text/plain", size: 4, sha256: "d".repeat(64) },
			],
			schedule: { kind: "now" },
			source: { draft: DRAFT, rev: 2, authors: [{ kind: "owner", id: USER }] },
		},
		contentHash: "a".repeat(64),
		flags: [{ code: "NEW_RECIPIENT", severity: "ack" }],
		flagsHash: "b".repeat(64),
		state: "PENDING_APPROVAL",
		stateReason: null,
		requiredUsers: [USER],
		expiresAt: 200,
	};
}

function scheduledReview(notBefore: number): SendReview {
	const input = review();
	return {
		...input,
		snapshot: {
			...input.snapshot,
			schedule: {
				kind: "at",
				notBefore,
				zone: "UTC",
				localWallTime: "2026-11-01T06:30+00:00",
				latenessSec: 3600,
				holdIfNewInbound: true,
			},
		},
	};
}

const nativeTemporal: unknown =
	Reflect.get(globalThis, "Temporal") ??
	runInNewContext("typeof Temporal === 'undefined' ? undefined : Temporal");

afterEach(async () => {
	cleanup();
	await closeApprovals();
	vi.unstubAllGlobals();
});

describe("ApprovalQueue", () => {
	it("displays actual pending snapshot DATA and has no approval or send action", () => {
		const input = review();
		const original = structuredClone(input);
		const forbiddenNetwork = vi.fn(() => {
			throw new Error("Unexpected network operation");
		});
		vi.stubGlobal("fetch", forbiddenNetwork);
		vi.stubGlobal("XMLHttpRequest", forbiddenNetwork);
		vi.stubGlobal("WebSocket", forbiddenNetwork);
		const { container } = render(
			createElement(ApprovalQueue, { items: [item()], reviews: [input] }),
		);
		expect(
			screen.getByText(
				"You approve a proposal in the trusted window of the desktop app. This page can't approve or send anything.",
			),
		).toBeDefined();
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Frozen proposal body");
		expect(screen.getByLabelText("Proposal footer").textContent).toBe("Frozen footer");
		expect(screen.getByText("Frozen subject")).toBeDefined();
		expect(screen.getByText("New recipient", { exact: true })).toBeDefined();
		expect(
			within(screen.getByRole("list", { name: "Proposal attachments" })).getByRole("listitem")
				.textContent,
		).toBe("note.txt, text/plain, 4 bytes");
		expect(container.querySelector("button,input,textarea,form,a,select")).toBeNull();
		expect(input).toEqual(original);
		expect(forbiddenNetwork).not.toHaveBeenCalled();
	});

	it.each([
		[
			"account",
			(input: SendReview): SendReview => ({
				...input,
				snapshot: { ...input.snapshot, account: OTHER },
			}),
		],
		[
			"draft",
			(input: SendReview): SendReview => ({
				...input,
				snapshot: { ...input.snapshot, source: { ...input.snapshot.source, draft: OTHER } },
			}),
		],
		[
			"revision",
			(input: SendReview): SendReview => ({
				...input,
				snapshot: { ...input.snapshot, source: { ...input.snapshot.source, rev: 1 } },
			}),
		],
		[
			"proposal",
			(input: SendReview): SendReview => ({
				...input,
				snapshot: { ...input.snapshot, outbox: OTHER },
			}),
		],
		[
			"content hash",
			(input: SendReview): SendReview => ({ ...input, contentHash: "e".repeat(64) }),
		],
		["flags hash", (input: SendReview): SendReview => ({ ...input, flagsHash: "e".repeat(64) })],
		["state", (input: SendReview): SendReview => ({ ...input, state: "APPROVED" })],
		["state reason", (input: SendReview): SendReview => ({ ...input, stateReason: "policy" })],
	] as const)("does not display a snapshot with a mismatched %s binding", (_name, alter) => {
		render(createElement(ApprovalQueue, { items: [item()], reviews: [alter(review())] }));
		expect(screen.getByText("Proposal details unavailable")).toBeDefined();
		expect(screen.queryByLabelText("Proposal body")).toBeNull();
		expect(screen.queryByText("Frozen subject")).toBeNull();
	});

	it("does not choose between duplicate reviews for the same proposal", () => {
		render(createElement(ApprovalQueue, { items: [item()], reviews: [review(), review()] }));
		expect(screen.getByText("Proposal details unavailable")).toBeDefined();
		expect(screen.queryByLabelText("Proposal body")).toBeNull();
	});

	it.each([
		["null attachments", { attachments: null }],
		["null attachment row", { attachments: [null] }],
		[
			"non-string attachment filename",
			{ attachments: [{ filename: 42, contentType: "text/plain", size: 1 }] },
		],
		[
			"invalid attachment size",
			{ attachments: [{ filename: "note.txt", contentType: "text/plain", size: -1 }] },
		],
		["null body", { body: null }],
		["null schedule", { schedule: null }],
		["unknown schedule", { schedule: { kind: "later" } }],
		["schedule without a time", { schedule: { kind: "at", notBefore: "soon", latenessSec: 900 } }],
		["schedule without a window", { schedule: { kind: "at", notBefore: 1, latenessSec: null } }],
		["null email fields", { email: null }],
		[
			"null recipient list",
			{ email: { from: "owner@example.invalid", to: null, cc: [], bcc: [], subject: "Subject" } },
		],
	] as const)(
		"falls back for matching bindings with %s instead of crashing the queue",
		(_name, fields) => {
			const input = review();
			const partial = {
				...input,
				snapshot: { ...input.snapshot, ...fields },
			} as unknown as SendReview;
			render(createElement(ApprovalQueue, { items: [item()], reviews: [partial] }));
			expect(screen.getByRole("heading", { name: "Pending approval queue" })).toBeDefined();
			expect(screen.getByText("Proposal details unavailable")).toBeDefined();
			expect(screen.queryByLabelText("Proposal body")).toBeNull();
			expect(screen.queryByRole("alert")).toBeNull();
		},
	);

	it("shows reapproval reason DATA and excludes completed proposals", () => {
		const pending = OutboxItem.parse({
			...item(),
			state: "NEEDS_REAPPROVAL",
			stateReason: "new_reply",
		});
		const completed = OutboxItem.parse({ ...item(), id: OTHER, state: "SENT", stateReason: null });
		render(createElement(ApprovalQueue, { items: [pending, completed] }));
		expect(screen.getByText("Needs approval again")).toBeDefined();
		expect(screen.getByText("New reply received")).toBeDefined();
		expect(screen.getAllByRole("article")).toHaveLength(1);
		expect(screen.queryByText(OTHER)).toBeNull();
	});

	it.each(StateReason.options)(
		"asks for a new approval without a warning only if it surely wasn't sent, for %s",
		(stateReason) => {
			const voided = OutboxItem.parse({ ...item(), state: "NEEDS_REAPPROVAL", stateReason });
			render(createElement(ApprovalQueue, { items: [voided] }));
			const [reason, next] = [...screen.getByRole("article").querySelectorAll("p")].map(
				({ textContent }) => textContent,
			);
			const twice =
				"Look among your sent messages before you send it again, so that it doesn't go out twice.";
			if (stateReason === "restored") {
				expect(reason).toBe("The hub was restored from a backup");
				expect(next).toBe(
					`The hub that you used before may have sent it or may still send it. ${twice}`,
				);
			} else if (stateReason === "not_found") {
				expect(reason).toBe("The hub couldn't confirm whether it was sent");
				expect(next).toBe(`It may already have gone out. ${twice}`);
			} else expect(next).toBe("It needs a new approval before it can go out.");
		},
	);

	it("takes the schedule from the frozen review and shows it in the owner's zone", () => {
		vi.stubGlobal("Temporal", nativeTemporal);
		const pending = { ...item(), notBefore: null, deliverBy: null };
		render(
			createElement(ApprovalQueue, {
				items: [pending],
				reviews: [scheduledReview(Date.UTC(2026, 10, 1, 6, 30))],
				ownerZone: "America/Chicago",
			}),
		);
		const times = screen.getAllByRole("time");
		expect(times.map((time) => [time.textContent, time.getAttribute("datetime")])).toEqual([
			["2026-11-01T01:30-05:00 (America/Chicago)", "2026-11-01T06:30:00.000Z"],
			["2026-11-01T01:30-06:00 (America/Chicago)", "2026-11-01T07:30:00.000Z"],
		]);
		expect(screen.queryByText("Send time")).toBeNull();
	});

	it("shows the frozen times in UTC where the browser can't convert them", () => {
		vi.stubGlobal("Temporal", undefined);
		render(
			createElement(ApprovalQueue, {
				items: [item()],
				reviews: [scheduledReview(Date.UTC(2026, 10, 1, 6, 30))],
				ownerZone: "America/Chicago",
			}),
		);
		expect(screen.getAllByRole("time").map((time) => time.textContent)).toEqual([
			"2026-11-01T06:30:00.000Z (UTC)",
			"2026-11-01T07:30:00.000Z (UTC)",
		]);
	});

	it("says nothing about the schedule without a frozen review, whatever the proposal holds", () => {
		const { container, rerender } = render(createElement(ApprovalQueue, { items: [item()] }));
		for (const label of ["Not before", "Deliver by", "Send time"])
			expect(screen.queryByText(label)).toBeNull();
		expect(screen.queryByText(/Not scheduled/)).toBeNull();
		expect(container.querySelector("time")).toBeNull();
		rerender(createElement(ApprovalQueue, { items: [item()], reviews: [review()] }));
		expect(screen.getByText("Send time").nextElementSibling?.textContent).toBe(
			"As soon as you approve it",
		);
	});

	it("doesn't invent a date for an accepted time outside the calendar", () => {
		const { container } = render(
			createElement(ApprovalQueue, {
				items: [item()],
				reviews: [scheduledReview(Number.MAX_SAFE_INTEGER)],
			}),
		);
		expect(screen.getAllByText("Time unavailable")).toHaveLength(2);
		expect(container.querySelector("time")).toBeNull();
	});

	it.each([
		[0, "0 bytes"],
		[1, "1 byte"],
		[2, "2 bytes"],
	])("counts %i in words", (size, words) => {
		const input = review();
		const attachments = input.snapshot.attachments.map((file) => ({ ...file, size }));
		render(
			createElement(ApprovalQueue, {
				items: [item()],
				reviews: [{ ...input, snapshot: { ...input.snapshot, attachments } }],
			}),
		);
		expect(
			within(screen.getByRole("list", { name: "Proposal attachments" })).getByRole("listitem")
				.textContent,
		).toBe(`note.txt, text/plain, ${words}`);
	});

	it("says why a proposal has no review and offers another try only after a failure", () => {
		const retry = vi.fn();
		const show = (missing: MissingReview | undefined) =>
			createElement(ApprovalQueue, {
				items: [item()],
				...(missing === undefined ? {} : { missing: { [ITEM]: missing } }),
				onRetryReview: retry,
			});
		const { rerender } = render(show("loading"));
		expect(screen.getByText("Loading the details.")).toBeDefined();
		expect(screen.queryByRole("button")).toBeNull();
		rerender(show(undefined));
		expect(screen.getByText("Proposal details unavailable")).toBeDefined();
		expect(screen.queryByRole("button")).toBeNull();
		rerender(show("failed"));
		expect(screen.getByText("The details couldn't be loaded.")).toBeDefined();
		screen.getByRole("button", { name: "Try again" }).click();
		rerender(show("unchecked"));
		expect(
			screen.getByText("The hub's answer doesn't fit this proposal, so it can't be checked here."),
		).toBeDefined();
		screen.getByRole("button", { name: "Try again" }).click();
		expect(retry.mock.calls).toEqual([[ITEM], [ITEM]]);
	});

	it("leads to the trusted window for a message that the app shows only there", () => {
		const { approvals } = approvalsHarness();
		const missing = { [ITEM]: "failed" } as const;
		const onRetryReview = vi.fn();
		render(createElement(ApprovalQueue, { items: [item()], missing, onRetryReview, approvals }));
		expect(
			screen.getByText("This page can't show the message. The trusted window shows all of it."),
		).toBeDefined();
		expect(screen.getAllByRole("button").map((each) => each.textContent)).toEqual([
			"Open the trusted window",
		]);
	});

	it("leads to the reply for a message that needs a new approval", () => {
		const { approvals } = approvalsHarness();
		const again = OutboxItem.parse({
			...item(),
			state: "NEEDS_REAPPROVAL",
			stateReason: "restored",
		});
		render(
			createElement(ApprovalQueue, { items: [again], missing: { [ITEM]: "failed" }, approvals }),
		);
		expect(
			screen.getByText(
				"This page can't show the message. Its text is in the reply that it came from.",
			),
		).toBeDefined();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("distinguishes an empty queue from invalid duplicate item DATA", () => {
		const rendered = render(createElement(ApprovalQueue, { items: [] }));
		expect(screen.getByText("No proposals awaiting approval")).toBeDefined();
		rendered.rerender(createElement(ApprovalQueue, { items: [item(), item()] }));
		expect(screen.getByRole("alert").textContent).toBe("Approval queue unavailable");
		expect(screen.queryByText("No proposals awaiting approval")).toBeNull();
	});

	it("keeps body, subject, filenames and URLs inert", () => {
		const input = review();
		const hostile = '<img src=x onerror="alert(1)"><a href="https://example.invalid">open</a>';
		const snapshot = input.snapshot;
		if (snapshot.kind !== "email") throw new Error("Expected an email snapshot");
		const malicious: SendReview = {
			...input,
			snapshot: {
				...snapshot,
				email: { ...snapshot.email, subject: hostile },
				body: { text: hostile, footer: hostile },
				attachments: [
					{ filename: hostile, contentType: "text/plain", size: 1, sha256: "d".repeat(64) },
				],
			},
		};
		const { container } = render(
			createElement(ApprovalQueue, { items: [item()], reviews: [malicious] }),
		);
		expect(screen.getByLabelText("Proposal body").textContent).toBe(hostile);
		expect(container.querySelector("img,a,script,svg,iframe,object")).toBeNull();
		expect(screen.queryByRole("link")).toBeNull();
	});

	it("shows the marks that would turn an attachment's name around", () => {
		const input = review();
		const attachments = [
			{
				filename: "DYTEST-\u202efdp.exe",
				contentType: "text/plain" as const,
				size: 4,
				sha256: "d".repeat(64),
			},
		];
		render(
			createElement(ApprovalQueue, {
				items: [item()],
				reviews: [{ ...input, snapshot: { ...input.snapshot, attachments } }],
			}),
		);
		expect(
			within(screen.getByRole("list", { name: "Proposal attachments" })).getByRole("listitem")
				.textContent,
		).toBe("DYTEST-\\u{202E}fdp.exe, text/plain, 4 bytes");
	});

	it("preserves a legacy absent sharing fact without inventing false", () => {
		const input = review();
		const { snapshot } = input;
		const chat: SendReview = {
			...input,
			snapshot: {
				v: snapshot.v,
				hub: snapshot.hub,
				epoch: snapshot.epoch,
				outbox: snapshot.outbox,
				account: snapshot.account,
				conversation: OTHER,
				kind: "chat",
				chat: {
					channelId: "C123",
					channelName: "general",
					channelType: "public",
					external: false,
					memberCount: 4,
					broadcast: false,
				},
				body: snapshot.body,
				attachments: [],
				schedule: snapshot.schedule,
				source: snapshot.source,
			},
		};
		render(createElement(ApprovalQueue, { items: [item()], reviews: [chat] }));
		expect(screen.getByText("Chat: general; public; sharing fact unavailable")).toBeDefined();
		expect(screen.queryByText(/not shared/)).toBeNull();
	});

	it("leads from each waiting proposal to the window that approves it", async () => {
		const { approvals, openReview } = approvalsHarness();
		const missed = { id: USER, state: "NEEDS_REAPPROVAL", stateReason: "missed" };
		const items = [{}, { id: OTHER }, missed].map((change) =>
			OutboxItem.parse({ ...item(), ...change }),
		);
		render(createElement(ApprovalQueue, { items, approvals }));
		const line = (id: string): HTMLElement => {
			const article = screen.getByText(id).closest("article");
			if (article === null) throw new Error("DYTEST proposal missing");
			return article;
		};
		// A proposal that needs a new approval has to be asked for again first.
		expect(
			[ITEM, OTHER, USER].map((id) => within(line(id)).queryAllByRole("button").length),
		).toEqual([1, 1, 0]);
		const open = within(line(OTHER)).getByRole("button", { name: "Open the trusted window" });
		expect(open.getAttribute("aria-describedby")?.split(" ")).toContain(
			within(line(OTHER)).getByRole("heading").id,
		);
		await act(async () => {
			fireEvent.click(open);
		});
		expect(openReview).toHaveBeenCalledExactlyOnceWith(
			{ kind: "send", ids: [OTHER] },
			expect.any(AbortSignal),
		);
		expect([ITEM, OTHER].map((id) => within(line(id)).getByRole("status").textContent)).toEqual([
			"",
			"The trusted window opened. You approve this send there. Without your approval it doesn't go out. To withdraw it, change its draft in the inbox and save it.",
		]);
	});

	it("says in a browser on which computer to approve, and offers no button", () => {
		const { approvals } = approvalsHarness("browser");
		render(createElement(ApprovalQueue, { items: [item()], approvals }));
		expect(
			screen.getByText(
				"You approve a proposal in the trusted window of the desktop app, on a computer that your hub has confirmed. This page can't approve or send anything.",
			),
		).toBeDefined();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("removes a previously displayed snapshot when its binding changes", () => {
		const input = review();
		const rendered = render(createElement(ApprovalQueue, { items: [item()], reviews: [input] }));
		expect(screen.getByLabelText("Proposal body")).toBeDefined();
		rendered.rerender(
			createElement(ApprovalQueue, {
				items: [item()],
				reviews: [{ ...input, snapshot: { ...input.snapshot, account: OTHER } }],
			}),
		);
		expect(screen.queryByLabelText("Proposal body")).toBeNull();
		expect(screen.getByText("Proposal details unavailable")).toBeDefined();
	});
});

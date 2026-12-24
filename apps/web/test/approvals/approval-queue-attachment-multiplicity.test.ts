import type { SendReview } from "@draftyak/protocol/device-api";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalQueue } from "../../src/approvals/ApprovalQueue.tsx";

const ITEM = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const DRAFT = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const USER = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

function proposal(attachments: SendReview["snapshot"]["attachments"], revision: number) {
	const contentHash = (revision === 1 ? "a" : "b").repeat(64);
	const flagsHash = "c".repeat(64);
	const item = OutboxItem.parse({
		id: ITEM,
		accountId: ACCOUNT,
		draftId: DRAFT,
		rev: revision,
		proposedBy: { kind: "owner", id: USER },
		contentHash,
		flagsHash,
		notBefore: null,
		deliverBy: null,
		requiredApprovals: 1,
		createdAt: 1,
		updatedAt: revision + 1,
		state: "PENDING_APPROVAL",
		stateReason: null,
	});
	const review: SendReview = {
		id: ITEM,
		snapshot: {
			v: 1,
			hub: "d".repeat(64),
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
			body: { text: "Frozen proposal body", footer: "" },
			attachments,
			schedule: { kind: "now" },
			source: { draft: DRAFT, rev: revision, authors: [{ kind: "owner", id: USER }] },
		},
		contentHash,
		flags: [],
		flagsHash,
		state: "PENDING_APPROVAL",
		stateReason: null,
		requiredUsers: [USER],
		expiresAt: 200,
	};
	return createElement(ApprovalQueue, { items: [item], reviews: [review] });
}

function attachmentDescriptions() {
	return within(screen.getByRole("list", { name: "Proposal attachments" }))
		.getAllByRole("listitem")
		.map((entry) => entry.textContent);
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it("keeps attachments with identical display metadata distinct in the frozen review", () => {
	const first = {
		filename: "note.txt",
		contentType: "text/plain",
		size: 4,
		sha256: "e".repeat(64),
	};
	const middle = { ...first, filename: "agenda.txt" };
	const last = { ...first, sha256: "f".repeat(64) };
	const errors = vi.spyOn(console, "error");
	const view = render(proposal([first, middle, last], 1));

	expect(attachmentDescriptions()).toEqual([
		"note.txt, text/plain, 4 bytes",
		"agenda.txt, text/plain, 4 bytes",
		"note.txt, text/plain, 4 bytes",
	]);

	view.rerender(proposal([first, middle], 2));
	expect(attachmentDescriptions()).toEqual([
		"note.txt, text/plain, 4 bytes",
		"agenda.txt, text/plain, 4 bytes",
	]);
	expect(errors).not.toHaveBeenCalled();
});

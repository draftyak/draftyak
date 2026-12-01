import { Draft, DraftRevision } from "@draftyak/protocol/entities/draft";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DraftComposer } from "../../src/composer/DraftComposer.tsx";

afterEach(cleanup);

it("keeps an unsaved edit while filtering, comparing and clearing revision history", () => {
	const draft = Draft.parse({
		id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
		accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
		conversationId: null,
		rev: 2,
		state: "open",
		createdAt: 1,
		updatedAt: 2,
	});
	const revision = (rev: number, body: string) =>
		DraftRevision.parse({
			draftId: draft.id,
			rev,
			author: { kind: "owner", id: draft.accountId },
			content: { channel: "chat", threadTs: null, broadcast: false, body },
			contentSha256: String(rev).repeat(64),
			flags: [],
			createdAt: rev,
		});
	const onEditIntent = vi.fn();
	render(
		createElement(DraftComposer, {
			draft,
			currentRevision: revision(2, "Second version"),
			history: [revision(1, "First version")],
			outboxItems: [],
			onEditIntent,
		}),
	);

	const editor = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft body" });
	fireEvent.change(editor(), { target: { value: "Unsaved work in progress" } });
	const history = within(screen.getByRole("region", { name: "Revision history" }));
	const filter = history.getByRole("searchbox", { name: "Filter revisions" });
	fireEvent.change(filter, { target: { value: "revision 1" } });
	expect(history.queryByRole("button", { name: "Revision 2" })).toBeNull();
	fireEvent.click(history.getByRole("button", { name: "Revision 1" }));
	const comparison = screen.getByRole("region", { name: "Body changes" });
	expect(comparison.querySelector("del")?.textContent).toBe("First");
	expect(comparison.querySelector("ins")?.textContent).toBe("Second");
	expect(editor().value).toBe("Unsaved work in progress");

	const clear = history.getByRole("button", { name: "Clear filter" });
	clear.focus();
	fireEvent.click(clear);
	expect(document.activeElement).toBe(filter);
	expect(history.getByRole("button", { name: "Revision 1" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(history.getByRole("button", { name: "Revision 2" }).getAttribute("aria-pressed")).toBe(
		"false",
	);
	expect(screen.getByRole("region", { name: "Revision 1 body" }).textContent).toBe("First version");
	expect(editor().value).toBe("Unsaved work in progress");
	expect(onEditIntent).not.toHaveBeenCalled();

	fireEvent.click(screen.getByRole("button", { name: "Request new revision" }));
	expect(onEditIntent).toHaveBeenCalledExactlyOnceWith({
		draftId: draft.id,
		expectedRev: 2,
		content: {
			channel: "chat",
			threadTs: null,
			broadcast: false,
			body: "Unsaved work in progress",
		},
	});
});

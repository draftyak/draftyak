import { DraftRevision } from "@draftyak/protocol/entities/draft";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RevisionDiff } from "../../src/composer/RevisionDiff.tsx";

function revision(rev: number, body: string): DraftRevision {
	return DraftRevision.parse({
		draftId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
		rev,
		author: { kind: "owner", id: "01ARZ3NDEKTSV4RRFFQ69G5FAW" },
		content: { channel: "chat", threadTs: null, broadcast: false, body },
		contentSha256: "a".repeat(64),
		flags: [],
		createdAt: rev,
	});
}

afterEach(() => cleanup());

describe("RevisionDiff grapheme boundaries", () => {
	it.each([
		["a combining mark", "q\u0301", "q\u0300"],
		["a joined emoji", "\u{1F469}\u200D\u{1F467}", "\u{1F468}\u200D\u{1F467}"],
	])("keeps the whole changed character together for %s", (_label, before, after) => {
		render(
			createElement(RevisionDiff, {
				before: revision(1, `Start ${before} end`),
				after: revision(2, `Start ${after} end`),
			}),
		);

		const diff = screen.getByLabelText("Body changes");
		expect(diff.querySelector("del")?.textContent).toBe(before);
		expect(diff.querySelector("ins")?.textContent).toBe(after);
		expect(diff.textContent).toBe(`Start ${before}${after} end`);
	});
});

import {
	type ReactElement,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useSyncExternalStore,
} from "react";
import type { DraftController, UnsavedText } from "../composer/draft-controller.ts";

export interface UnsavedRepliesProps {
	readonly drafts: Pick<DraftController, "getSnapshot" | "subscribe" | "dropLeft">;
	/** True once the hub no longer has the account. */
	readonly isGone: (accountId: string) => boolean;
	/** Gets the keyboard when the last text here is dropped. */
	readonly home: RefObject<HTMLElement | null>;
}

function LeftReply({
	text: { subject, body },
	gone,
	onDrop,
}: {
	readonly text: UnsavedText;
	readonly gone: boolean;
	readonly onDrop: () => void;
}): ReactElement {
	const id = useId();
	return (
		<li>
			<p role="alert">
				{gone
					? "The account of this reply is gone, so your text can't be saved there any more. Copy it if you still need it."
					: "This reply was closed before your text was saved. Open its conversation again to go on with it, or copy it from here."}
			</p>
			<label htmlFor={id}>
				Your unsaved text
				{subject !== null && (
					<>
						{" for "}
						<bdi>{subject || "No subject"}</bdi>
					</>
				)}
			</label>
			<textarea id={id} readOnly dir="auto" rows={6} value={body} />
			<button type="button" onClick={onDrop}>
				Drop this text
			</button>
		</li>
	);
}

/**
 * Keeps unsaved text from going without a word, whichever view is shown: the browser asks before
 * the window closes, and a text whose reply has left the screen is listed here.
 */
export function UnsavedReplies({ drafts, isGone, home }: UnsavedRepliesProps): ReactElement | null {
	const { left, unsaved } = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot);
	const list = useRef<HTMLUListElement>(null);
	const before = useRef(left);
	useEffect(() => {
		if (!unsaved) return;
		const ask = (event: BeforeUnloadEvent): void => event.preventDefault();
		window.addEventListener("beforeunload", ask);
		return () => window.removeEventListener("beforeunload", ask);
	}, [unsaved]);
	useLayoutEffect(() => {
		if (before.current === left) return;
		before.current = left;
		const { activeElement, body } = document;
		// The reply that had the keyboard is gone, or the button that was pressed here.
		if (activeElement === null || activeElement === body)
			(list.current?.querySelector("textarea") ?? home.current)?.focus();
	}, [left, home]);
	if (left.length === 0) return null;
	return (
		<section className="application__left" aria-label="Unsaved replies">
			<ul ref={list}>
				{left.map((text) => (
					<LeftReply
						key={text.draftId}
						text={text}
						gone={isGone(text.accountId)}
						onDrop={() => drafts.dropLeft(text.draftId)}
					/>
				))}
			</ul>
		</section>
	);
}

import {
	type MouseEvent,
	type ReactElement,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { DraftController, UnsavedText } from "../composer/draft-controller.ts";

export interface UnsavedRepliesProps {
	readonly drafts: Pick<DraftController, "getSnapshot" | "subscribe" | "dropLeft">;
	/** By account, also of those that are gone. */
	readonly aliases: ReadonlyMap<string, string>;
	/** True once the hub no longer has the account. */
	readonly isGone: (accountId: string) => boolean;
	/** Gets the keyboard when the last text here is dropped. */
	readonly home: RefObject<HTMLElement | null>;
}

/** The second click of a double click hits what nobody has read yet. */
const once =
	(action: () => void) =>
	({ detail }: MouseEvent): void => {
		if (detail < 2) action();
	};

function LeftReply({
	text: { subject, body },
	alias,
	gone,
	onDrop,
}: {
	readonly text: UnsavedText;
	readonly alias: string | undefined;
	readonly gone: boolean;
	readonly onDrop: () => void;
}): ReactElement {
	const id = useId();
	const label = `${id}-label`;
	const [asking, setAsking] = useState(false);
	return (
		<li>
			<p role="alert">
				{gone
					? "The account of this reply is gone, so your text can't be saved there any more. Copy it if you still need it."
					: "This text isn't saved yet. Go back to its reply to save it, or copy it from here."}
			</p>
			<label id={label} htmlFor={id}>
				Your unsaved text
				{subject !== null && (
					<>
						{" for "}
						<bdi>{subject || "No subject"}</bdi>
					</>
				)}
				{alias !== undefined && (
					<>
						{", account "}
						<bdi>{alias}</bdi>
					</>
				)}
			</label>
			<textarea id={id} readOnly dir="auto" rows={6} value={body} />
			{asking && <p role="alert">Your text isn't saved. If you drop it, it's lost.</p>}
			<div className="application__left-choices">
				{/* It stays the same button, so a key that is pressed once too often keeps the text. */}
				<button type="button" aria-describedby={label} onClick={once(() => setAsking(!asking))}>
					{asking ? "Keep my text" : "Drop this text"}
				</button>
				{asking && (
					<button type="button" aria-describedby={label} onClick={once(onDrop)}>
						Drop my text
					</button>
				)}
			</div>
		</li>
	);
}

/** The reply that had the keyboard is gone, or the button that was pressed here. */
function takeKeyboard(list: HTMLElement | null, home: HTMLElement | null): void {
	const { activeElement, body } = document;
	if (activeElement === null || activeElement === body)
		(list?.querySelector("textarea") ?? home)?.focus();
}

/**
 * Keeps unsaved text from going without a word, whichever view is shown: the browser asks before
 * the window closes, and a text whose reply has left the screen is listed here.
 */
export function UnsavedReplies({
	drafts,
	aliases,
	isGone,
	home,
}: UnsavedRepliesProps): ReactElement | null {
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
		if (before.current !== left) takeKeyboard(list.current, home.current);
	}, [left, home]);
	useEffect(() => {
		if (before.current === left) return;
		before.current = left;
		// A question that closed at the same moment had the keyboard until now.
		takeKeyboard(list.current, home.current);
	}, [left, home]);
	if (left.length === 0) return null;
	return (
		<section className="application__left" aria-label="Unsaved replies">
			<ul ref={list}>
				{left.map((text) => (
					<LeftReply
						key={text.draftId}
						text={text}
						alias={aliases.get(text.accountId)}
						gone={isGone(text.accountId)}
						onDrop={() => drafts.dropLeft(text.draftId)}
					/>
				))}
			</ul>
		</section>
	);
}

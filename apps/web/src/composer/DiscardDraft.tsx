import {
	type MouseEvent,
	type ReactElement,
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { AUTHORS } from "./DraftHistory.tsx";
import {
	type DiscardBlock,
	type DraftController,
	discardBlock,
	type ReadyDraft,
} from "./draft-controller.ts";
import { ignoreRepeatedKey } from "./ignore-repeated-key.ts";
import { QuestionDialog } from "./QuestionDialog.tsx";

export interface DiscardDraftProps {
	readonly controller: DraftController;
	readonly snapshot: ReadyDraft;
	/** The text of the draft. */
	readonly field: RefObject<HTMLTextAreaElement | null>;
}

const HELD: Readonly<Partial<Record<DiscardBlock, string>>> = {
	saving: "Wait until it's clear whether your text was saved. Then you can discard the draft.",
	locked: "An approved send holds this draft, so it can't be discarded now.",
	waiting:
		"A request to send this draft waits for your approval, so it can't be discarded now. To withdraw the request, change the text and save it. Then you can discard the draft.",
};

const PROBLEMS: Readonly<Partial<Record<ReadyDraft["discard"], string>>> = {
	unknown: "The hub can't be reached, so it isn't clear whether the draft was discarded.",
	refused: "The hub refused to discard the draft, so nothing was changed.",
	failed: "The draft wasn't discarded. You can try again.",
};

/** What became of the owner's wish. */
function statusText(
	{ draft, revision, discard }: ReadyDraft,
	block: DiscardBlock | null,
): string | undefined {
	if (discard === "discarding") return "Discarding the draft.";
	if (discard === "checking")
		return "The hub didn't answer. Checking whether the draft was discarded.";
	if (discard === "discarded") return "The draft was discarded.";
	if (discard === block) return HELD[discard];
	if (discard !== "conflict") return undefined;
	if (draft.state === "sent") return "The draft wasn't discarded, because it was sent first.";
	return block === null
		? `The draft wasn't discarded, because revision ${revision.rev} (${AUTHORS[revision.author.kind]}) came first. Look at it before you discard it.`
		: undefined;
}

/** Throws the draft away after a question. The hub keeps a draft that is sent or about to be. */
export function DiscardDraft({ controller, snapshot, field }: DiscardDraftProps): ReactElement {
	const { draft, revision, changed, discard } = snapshot;
	const id = useId();
	const place = useRef<HTMLElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const focused = useRef(false);
	/** The revision that the owner saw when the question came up. */
	const [asked, ask] = useState<number>();
	const block = discardBlock(snapshot);
	// The draft ended or a send holds it since. That is said beside the button.
	if (asked !== undefined && block !== null) ask(undefined);
	const ended = block === "ended";
	const status = statusText(snapshot, block);
	const problem = discard === "unknown" || block === null ? PROBLEMS[discard] : undefined;
	const why = status === undefined && block !== null ? HELD[block] : undefined;
	const answered = status !== undefined;
	useLayoutEffect(() => {
		const { activeElement, body } = document;
		if (!ended || !focused.current || (activeElement !== null && activeElement !== body)) return;
		// The button had the focus and is gone. What is said in its place comes next, or else the text.
		(answered ? place : field).current?.focus();
	}, [ended, answered, field]);
	const keep = (): void => ask(undefined);
	const confirm = ({ detail }: MouseEvent): void => {
		// The second click of a double click on the first button lands before the question is read.
		if (detail > 1 || asked === undefined) return;
		ask(undefined);
		void controller.discard(draft.id, asked);
	};
	return (
		<>
			<section
				ref={place}
				className="draft-discard"
				aria-label="Discard this draft"
				tabIndex={-1}
				onKeyDown={ignoreRepeatedKey}
				onFocusCapture={() => {
					focused.current = true;
				}}
				onBlurCapture={({ target }) => {
					// In another window's favor the element stays the active one, and the focus comes back.
					if (target.ownerDocument.activeElement !== target) focused.current = false;
				}}
			>
				<div id={`${id}-state`}>
					<p role="status">{status}</p>
					{problem !== undefined && <p role="alert">{problem}</p>}
					{why !== undefined && <p>{why}</p>}
				</div>
				{discard === "unknown" && (
					<button
						type="button"
						onClick={() => {
							// The pressed button leaves the screen, so the focus goes to where the answer appears.
							place.current?.focus();
							controller.retry();
						}}
					>
						Check again
					</button>
				)}
				{!ended && (
					<button
						ref={button}
						type="button"
						aria-haspopup="dialog"
						aria-disabled={block !== null || undefined}
						aria-describedby={`${id}-state`}
						onClick={() => {
							if (block === null) ask(revision.rev);
						}}
					>
						Discard draft
					</button>
				)}
			</section>
			<QuestionDialog
				open={asked !== undefined}
				title="Discard this draft?"
				reason={`A discarded draft can't be changed, sent or brought back.${
					changed ? " The text that you haven't saved is lost as well." : ""
				}`}
				onKeep={keep}
				onFocusLost={() => (button.current ?? field.current)?.focus()}
			>
				<button type="button" onClick={keep}>
					Keep the draft
				</button>
				<button type="button" onClick={confirm}>
					Discard the draft
				</button>
			</QuestionDialog>
		</>
	);
}

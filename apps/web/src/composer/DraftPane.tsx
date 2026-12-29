import {
	type ReactElement,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import { SuggestReplyPanel } from "../features/ai-drafting/SuggestReplyPanel.tsx";
import { type Suggestions, suggestedRevision } from "../features/ai-drafting/suggestions.ts";
import type { InboxWorkspaceComposer } from "../inbox/InboxWorkspace.tsx";
import { AUTHORS } from "./DraftHistory.tsx";
import type { DraftController, DraftSnapshot, ReadyDraft } from "./draft-controller.ts";
import { SendRequestPanel } from "./SendRequestPanel.tsx";
import type { SendRequests } from "./send-request.ts";
import "./draft-pane.css";

export interface DraftPaneProps {
	readonly controller: DraftController;
	/** The open conversation, whose reply draft is shown. */
	readonly accountId: string | null;
	readonly conversationId: string | null;
	/** The body of the message being answered, as the inbox shows it. */
	readonly sourceBody?: ReactNode;
	/** With this the owner can ask for a suggestion that becomes the draft's next revision. */
	readonly suggestions?: Suggestions;
	/** Shows the page where the owner chooses and sets up AI providers, if there is one. */
	readonly onOpenProviders?: (() => void) | undefined;
	/** With this the owner can ask for a send of the saved reply. */
	readonly sendRequests?: SendRequests;
	/** The owner's time zone, null while it isn't known. */
	readonly ownerZone?: string | null;
	readonly renderInbox: (composer: InboxWorkspaceComposer) => ReactNode;
}

type TextField = RefObject<HTMLTextAreaElement | null>;

interface Message {
	readonly text: string;
	readonly problem: boolean;
}

const news = (text: string): Message => ({ text, problem: false });
const problem = (text: string): Message => ({ text, problem: true });

function textMessage(snapshot: ReadyDraft): Message | undefined {
	const { draft, revision, locks, save, changed, superseded } = snapshot;
	const newest = `${revision.rev} (${AUTHORS[revision.author.kind]})`;
	if (save === "saving") return news("Saving your text.");
	if (save === "checking")
		return news("The hub didn't answer. Checking whether your text was saved.");
	if (save === "unknown")
		return problem(
			"The hub can't be reached, so it isn't clear whether your text was saved. It's kept here.",
		);
	if (draft.state !== "open")
		return changed ? problem("Your text wasn't saved. Copy it if you still need it.") : undefined;
	if (locks.length > 0 || save === "locked")
		return news(
			`An approved send holds this draft, so it can't be changed now.${
				changed ? " Your text isn't saved, but it's kept here." : ""
			}`,
		);
	if (save === "refused")
		return problem(
			changed
				? "The hub refused to save your text. It's kept here, but it isn't saved."
				: "The hub refused to save this reply again.",
		);
	if (superseded)
		return news(
			save === "conflict"
				? `Your text wasn't saved, because revision ${newest} came first. It's kept here.`
				: save === "failed"
					? `Revision ${newest} is the newest one now, and it isn't your text. Yours is kept here.`
					: `Revision ${newest} was saved while you were writing. Your text is kept here.`,
		);
	if (save === "failed")
		return problem("Your text wasn't saved. It's kept here, so you can save it again.");
	if (save !== "saved") return undefined;
	return news(
		`Saved as revision ${newest}.${changed ? " What you wrote since isn't saved yet." : ""}`,
	);
}

/** A suggestion is marked as one until the owner changes it. Saving it unchanged doesn't count. */
function originText(snapshot: ReadyDraft): string | undefined {
	const { draft, revision, changed } = snapshot;
	const suggested = suggestedRevision(snapshot)?.content.body;
	return draft.state === "open" && !changed && suggested === revision.content.body
		? "This text is a suggestion. Nobody has changed it yet."
		: undefined;
}

function DraftNotice({
	controller,
	snapshot,
	field,
	onOtherDraft,
}: {
	readonly controller: DraftController;
	readonly snapshot: ReadyDraft;
	readonly field: TextField;
	readonly onOtherDraft: () => void;
}): ReactElement {
	const { draft, revision, locks, save, changed, superseded, refresh, otherDraft } = snapshot;
	const message = textMessage(snapshot);
	const undecided = superseded && draft.state === "open" && locks.length === 0;
	const unsure = save === "checking" || save === "unknown";
	const saving = save === "saving" || unsure;
	const act = (action: () => void) => () => {
		// The pressed button leaves the screen, so the cursor goes back to the text.
		field.current?.focus();
		action();
	};
	return (
		<div className="draft-notice">
			<p role="status">{message?.problem === false ? message.text : ""}</p>
			{message?.problem && <p role="alert">{message.text}</p>}
			{message === undefined && changed && <p>Your text isn't saved yet.</p>}
			{save === "unknown" && (
				<button type="button" onClick={act(controller.retry)}>
					Check again
				</button>
			)}
			{undecided && !saving && (
				<>
					<details>
						<summary>Show revision {revision.rev}</summary>
						<pre dir="auto">{revision.content.body}</pre>
					</details>
					<button type="button" onClick={act(() => void controller.keepMine())}>
						Save my text on top of revision {revision.rev}
					</button>
					<button type="button" onClick={act(controller.takeNewer)}>
						Drop my text and use revision {revision.rev}
					</button>
				</>
			)}
			{(refresh === "failed" || refresh === "retrying") && !unsure && (
				<>
					<p role="alert">The draft couldn't be refreshed. This is what was loaded last.</p>
					<button
						type="button"
						aria-disabled={refresh === "retrying" || undefined}
						onClick={act(controller.retry)}
					>
						{refresh === "retrying" ? "Refreshing the draft" : "Refresh the draft again"}
					</button>
				</>
			)}
			{otherDraft && (
				<>
					<p>This conversation has another open draft.</p>
					<button type="button" onClick={onOtherDraft}>
						Open the other draft
					</button>
				</>
			)}
		</div>
	);
}

function OlderRevisions({
	older,
	onLoad,
}: {
	readonly older: ReadyDraft["older"];
	readonly onLoad: () => void;
}): ReactElement {
	const place = useRef<HTMLDivElement>(null);
	const pressed = useRef(false);
	useLayoutEffect(() => {
		if (older === "loading") return;
		const element = place.current;
		// The last page takes the button away, so its focus stays at this place.
		if (
			older === "none" &&
			pressed.current &&
			element?.ownerDocument.activeElement === element?.ownerDocument.body
		)
			element?.focus();
		pressed.current = false;
	}, [older]);
	return (
		<div ref={place} className="draft-older" tabIndex={-1}>
			{older === "failed" && <p role="alert">Older revisions couldn't be loaded.</p>}
			{older === "none" ? (
				<p>All revisions are listed.</p>
			) : (
				<button
					type="button"
					aria-disabled={older === "loading" || undefined}
					onClick={(event) => {
						const button = event.currentTarget;
						pressed.current = button.ownerDocument.activeElement === button;
						onLoad();
					}}
				>
					{older === "loading" ? "Loading older revisions" : "Show older revisions"}
				</button>
			)}
		</div>
	);
}

function LeaveQuestion({
	snapshot,
	onStay,
	onLeave,
}: {
	readonly snapshot: DraftSnapshot;
	readonly onStay: () => void;
	readonly onLeave: () => void;
}): ReactElement {
	const { asking } = snapshot;
	const dialog = useRef<HTMLDialogElement>(null);
	const heading = useId();
	const reason = useId();
	useLayoutEffect(() => {
		const element = dialog.current;
		if (element === null) return;
		if (asking && !element.open) element.showModal();
		else if (!asking && element.open) {
			element.close();
			// The button that led here can be gone already. The focus must not stay in a closed dialog.
			const { activeElement } = element.ownerDocument;
			if (activeElement instanceof HTMLElement && element.contains(activeElement))
				activeElement.blur();
		}
	}, [asking]);
	const save = snapshot.status === "ready" ? snapshot.save : undefined;
	return (
		<dialog
			ref={dialog}
			className="leave-question"
			aria-labelledby={heading}
			aria-describedby={reason}
			// Escape means to stay. The browser tells of the closed dialog only a moment later, and a
			// press in between has to find the question answered.
			onCancel={onStay}
			onClose={() => {
				// A browser can also close the dialog without asking first.
				if (dialog.current?.open !== true) onStay();
			}}
		>
			<h2 id={heading}>Leave this reply?</h2>
			<p id={reason}>
				{save === "saving" || save === "checking"
					? "Your text is still being saved. This question goes away once it's saved. If you leave now, it may be lost."
					: save === "unknown"
						? "It isn't clear whether your text was saved. If you leave now, it may be lost."
						: "Your text isn't saved. If you leave now, it's lost."}
			</p>
			<div className="leave-question__choices">
				<button type="button" onClick={onStay}>
					Stay and keep my text
				</button>
				<button type="button" onClick={onLeave}>
					Leave and drop my text
				</button>
			</div>
		</dialog>
	);
}

function composerSlot(
	{
		controller,
		accountId,
		conversationId,
		sourceBody,
		suggestions,
		onOpenProviders,
		sendRequests,
		ownerZone = null,
	}: Omit<DraftPaneProps, "renderInbox">,
	snapshot: DraftSnapshot,
	field: TextField,
	onOtherDraft: () => void,
): InboxWorkspaceComposer {
	const scope = { accountId, conversationId };
	if (accountId === null || conversationId === null) return { ...scope, status: "none" };
	// Until the controller has followed the selection, it still describes another conversation.
	if (snapshot.accountId !== accountId || snapshot.conversationId !== conversationId)
		return { ...scope, status: "loading" };
	if (snapshot.status === "error") return { ...scope, status: "error", retry: controller.retry };
	if (snapshot.status !== "ready")
		return { ...scope, status: snapshot.status === "loading" ? "loading" : "none" };
	return {
		...scope,
		status: "ready",
		props: {
			draft: snapshot.draft,
			currentRevision: snapshot.revision,
			history: snapshot.history,
			outboxItems: snapshot.locks,
			onEditIntent: controller.save,
			sourceBodyDisclosure: sourceBody,
			host: {
				editor: snapshot.editor,
				field,
				origin: originText(snapshot),
				notice: (
					<>
						<DraftNotice
							controller={controller}
							snapshot={snapshot}
							field={field}
							onOtherDraft={onOtherDraft}
						/>
						{suggestions !== undefined && (
							<SuggestReplyPanel
								suggestions={suggestions}
								snapshot={snapshot}
								onOpenProviders={onOpenProviders}
							/>
						)}
						{sendRequests !== undefined && (
							<SendRequestPanel
								requests={sendRequests}
								snapshot={snapshot}
								ownerZone={ownerZone}
								onSaveAgain={controller.saveAgain}
							/>
						)}
					</>
				),
				olderRevisions: <OlderRevisions older={snapshot.older} onLoad={controller.loadOlder} />,
			},
		},
	};
}

/** Joins a draft controller to the inbox: the composer slot, and the question before leaving. */
export function DraftPane({
	controller,
	accountId,
	conversationId,
	sourceBody,
	suggestions,
	onOpenProviders,
	sendRequests,
	ownerZone,
	renderInbox,
}: DraftPaneProps): ReactElement {
	const snapshot = useSyncExternalStore(
		controller.subscribe,
		controller.getSnapshot,
		controller.getSnapshot,
	);
	const field = useRef<HTMLTextAreaElement>(null);
	const left = useRef<string | null>(null);
	const draftId = snapshot.status === "ready" ? snapshot.draft.id : null;
	useLayoutEffect(() => {
		if (draftId === null || left.current === null || draftId === left.current) return;
		left.current = null;
		// The button that asked for the other draft is gone. Unless the owner went elsewhere, something
		// around the new text has the focus, and the cursor goes into it.
		if (document.activeElement?.contains(field.current)) field.current?.focus();
	}, [draftId]);
	useEffect(() => {
		left.current = null;
		controller.open(accountId, conversationId);
	}, [controller, accountId, conversationId]);
	useEffect(() => () => controller.stay(), [controller]);
	const composer = useMemo(() => {
		const openOther = (): void => {
			left.current = snapshot.status === "ready" ? snapshot.draft.id : null;
			void controller.openOtherDraft();
		};
		return composerSlot(
			{
				controller,
				accountId,
				conversationId,
				sourceBody,
				suggestions,
				onOpenProviders,
				sendRequests,
				ownerZone,
			},
			snapshot,
			field,
			openOther,
		);
	}, [
		controller,
		accountId,
		conversationId,
		sourceBody,
		suggestions,
		onOpenProviders,
		sendRequests,
		ownerZone,
		snapshot,
	]);
	return (
		<>
			{renderInbox(composer)}
			<LeaveQuestion snapshot={snapshot} onStay={controller.stay} onLeave={controller.leave} />
		</>
	);
}

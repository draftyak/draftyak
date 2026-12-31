import { type KeyboardEvent, type ReactElement, type ReactNode, useId, useRef } from "react";
import type { MailSearchHit, MailSearchSnapshot } from "./mail-search-controller.ts";
import { conversationTitle, displayTime } from "./presentation.ts";
import "./conversations.css";
import "./mail-search.css";

/** The hub takes no longer query. */
const MAX_TEXT = 256;

const PLACES = { text: "", people: "Name or address: ", subject: "Subject: " } as const;

/** Nothing typed here goes into an address, a form or the browser's own memory of forms. */
export function MailSearchField({
	text,
	onText,
}: {
	readonly text: string;
	readonly onText: (text: string) => void;
}): ReactElement {
	const inputId = useId();
	const helpId = `${inputId}-help`;
	const input = useRef<HTMLInputElement>(null);

	function clear(): void {
		onText("");
		input.current?.focus();
	}

	return (
		<search className="mail-search">
			<label htmlFor={inputId}>Search mail</label>
			<p id={helpId}>Finds mail with all your words in its subject, people or text</p>
			<input
				id={inputId}
				ref={input}
				type="search"
				value={text}
				maxLength={MAX_TEXT}
				autoComplete="off"
				autoCorrect="off"
				autoCapitalize="none"
				spellCheck={false}
				enterKeyHint="search"
				aria-describedby={helpId}
				onChange={(event) => onText(event.currentTarget.value)}
				onKeyDown={(event) => {
					const { altKey, ctrlKey, metaKey, shiftKey, nativeEvent } = event;
					if (event.key !== "Escape" || altKey || ctrlKey || metaKey || shiftKey) return;
					if (nativeEvent.isComposing || text === "") return;
					event.preventDefault();
					event.stopPropagation();
					clear();
				}}
			/>
			{text !== "" && (
				<button type="button" onClick={clear}>
					Clear search
				</button>
			)}
		</search>
	);
}

function outcome(found: MailSearchSnapshot): string {
	switch (found.status) {
		case "none":
		case "closed":
			return "";
		case "unsearchable":
			return "Type a letter or a number to search.";
		case "searching":
			return "Searching";
		case "refused":
			return "That's too much for one search. Try fewer words.";
		case "missing":
		case "error":
			return "The search isn't available.";
		case "ready": {
			const { length } = found.hits;
			if (length === 0) return "No mail found.";
			const count = length === 1 ? "1 mail" : `${length} mails`;
			return found.older === "none" ? `${count} found` : `The newest ${count} found`;
		}
	}
}

function moveFocus(event: KeyboardEvent<HTMLButtonElement>): void {
	if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
	const rows = [...(event.currentTarget.closest("ul")?.querySelectorAll("button") ?? [])];
	const index = rows.indexOf(event.currentTarget);
	const targets = new Map([
		["ArrowDown", rows[index + 1]],
		["ArrowUp", rows[index - 1]],
		["Home", rows[0]],
		["End", rows.at(-1)],
	]);
	if (!targets.has(event.key)) return;
	event.preventDefault();
	targets.get(event.key)?.focus();
}

function Hit({
	hit,
	current,
	onOpen,
}: {
	readonly hit: MailSearchHit;
	readonly current: boolean;
	readonly onOpen: (hit: MailSearchHit) => void;
}): ReactElement {
	const { place } = hit;
	const title = conversationTitle(hit.conversation);
	const time = displayTime(hit.sentAt);
	return (
		<li className="mail-search__hit">
			<button
				type="button"
				className="inbox-panel__conversation"
				aria-current={current ? "true" : undefined}
				onClick={() => onOpen(hit)}
				onKeyDown={moveFocus}
			>
				<strong>
					<bdi>{title.text}</bdi>
				</strong>
				{place !== null && (
					<span>
						{PLACES[place.field]}
						<bdi>
							{place.before}
							<mark>{place.match}</mark>
							{place.after}
						</bdi>
					</span>
				)}
				<time dateTime={time.dateTime ?? undefined}>{time.text}</time>
			</button>
		</li>
	);
}

/** What was found, in place of the list of conversations. Everything from a mail stays text. */
export function MailSearchResults({
	found,
	openMessageId,
	onOpen,
	onRetry,
	footer,
}: {
	readonly found: MailSearchSnapshot;
	readonly openMessageId: string | null;
	readonly onOpen: (hit: MailSearchHit) => void;
	readonly onRetry: () => void;
	/** Shown below the hits, for example to load more. */
	readonly footer?: ReactNode;
}): ReactElement {
	const headingId = useId();
	const ready = found.status === "ready" ? found : undefined;
	return (
		<section className="inbox-panel mail-search__results" tabIndex={-1} aria-labelledby={headingId}>
			<h2 id={headingId}>Search results</h2>
			<p role="status">{outcome(found)}</p>
			{(found.status === "error" || found.status === "missing") && (
				<>
					<p>If this stays, update your hub. An older one can't search.</p>
					<button type="button" onClick={onRetry}>
						Search again
					</button>
				</>
			)}
			{ready !== undefined && (
				<>
					{!ready.complete && (
						<p>Your hub is still loading older mail of this account, so some may be missing.</p>
					)}
					{ready.hits.length > 0 && (
						<ul className="mail-search__hits" aria-label="Search results">
							{ready.hits.map((hit) => (
								<Hit key={hit.id} hit={hit} current={hit.id === openMessageId} onOpen={onOpen} />
							))}
						</ul>
					)}
					{footer}
					<p>
						{ready.oldestAt === null
							? "Your hub keeps no text of this account's mail, so it has nothing to search."
							: `Your hub searches the mail whose text it keeps, back to ${displayTime(ready.oldestAt).text}, without trash and spam. It finds other mail from the list again once you open it.`}
					</p>
				</>
			)}
		</section>
	);
}

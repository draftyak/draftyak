import type { Conversation } from "@draftyak/protocol/entities/conversation";
import {
	defaultRangeExtractor,
	observeElementOffset,
	useVirtualizer,
} from "@tanstack/react-virtual";
import {
	type KeyboardEvent,
	type ReactElement,
	useCallback,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { ListPlace } from "./list-place.ts";
import { conversationTitle, displayTime, readConversations } from "./presentation.ts";
import "./conversations.css";

export type ConversationListData =
	| { readonly status: "loading" }
	| { readonly status: "error" }
	| { readonly status: "ready"; readonly items: readonly Conversation[] };

export interface ConversationListIntents {
	selectConversation(id: Conversation["id"]): void;
	retry(): void;
}

export interface ConversationListProps {
	readonly data: ConversationListData;
	readonly selectedConversationId: Conversation["id"] | null;
	readonly intents: ConversationListIntents;
	/** With this the list comes back where it was left. */
	readonly place?: ListPlace | undefined;
}

const ROW_HEIGHT = 320;
/** The stylesheet never makes the list higher than this. */
const INITIAL_HEIGHT = 640;

function readRows(data: ConversationListData): readonly Conversation[] | undefined {
	try {
		if (data.status !== "ready" || !Array.isArray(data.items)) return undefined;
		return readConversations(data.items);
	} catch {
		return undefined;
	}
}

/** An element that isn't shown has no height and says 0, wherever it was scrolled to. */
function isHidden(element: Element | null): boolean {
	return element?.clientHeight === 0;
}

/** How many places the rows on screen moved. A row that moved on its own doesn't count. */
function shiftOnScreen(
	before: readonly Conversation[],
	rows: readonly Conversation[],
	scrollTop: number,
	height: number,
): number | undefined {
	const last = Math.floor((scrollTop + height - 1) / ROW_HEIGHT);
	for (let index = Math.floor(scrollTop / ROW_HEIGHT); index <= last; index++) {
		const row = before[index];
		const next = rows.findIndex(
			({ id, lastMessageAt }) => id === row?.id && lastMessageAt === row.lastMessageAt,
		);
		if (next >= 0) return next - index;
	}
	return undefined;
}

/** The same rows as before, if one of them is still there. At the very top new mail comes into view. */
function startOffset(place: ListPlace | undefined, rows: readonly Conversation[] = []): number {
	const last = place?.read();
	if (last === undefined || last.scrollTop === 0) return 0;
	const shift = shiftOnScreen(last.rows, rows, last.scrollTop, INITIAL_HEIGHT);
	return shift === undefined ? 0 : last.scrollTop + shift * ROW_HEIGHT;
}

function Spacer({ rows }: { readonly rows: number }): ReactElement {
	return (
		<li role="presentation" aria-hidden="true" className="inbox-panel__gap">
			<svg width={1} height={rows * ROW_HEIGHT} aria-hidden="true" focusable="false" />
		</li>
	);
}

export function ConversationList({
	data,
	selectedConversationId,
	intents,
	place,
}: ConversationListProps): ReactElement {
	const headingId = useId();
	const filterId = useId();
	const filterHelpId = `${filterId}-help`;
	const section = useRef<HTMLElement | null>(null);
	const filterControl = useRef<HTMLInputElement | null>(null);
	const filterControls = useRef<HTMLDivElement | null>(null);
	const viewport = useRef<HTMLDivElement | null>(null);
	const controls = useRef(new Map<string, HTMLButtonElement>());
	const focusInside = useRef(false);
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const [focusTarget, setFocusTarget] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const registerFilterControls = useCallback((element: HTMLDivElement | null): void => {
		const previous = filterControls.current;
		if (element === null && previous?.contains(previous.ownerDocument.activeElement)) {
			section.current?.focus({ preventScroll: true });
		}
		filterControls.current = element;
	}, []);
	const loadedRows = readRows(data);
	const normalizedQuery = query.trim().toLowerCase();
	const rows = normalizedQuery
		? loadedRows?.filter((conversation) => {
				const title = conversation.channel === "email" ? conversation.subject : conversation.name;
				return title?.text.toLowerCase().includes(normalizedQuery) ?? false;
			})
		: loadedRows;
	const [initialOffset] = useState(() => startOffset(place, rows));
	const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
		count: rows?.length ?? 0,
		getScrollElement: () => viewport.current,
		estimateSize: () => ROW_HEIGHT,
		getItemKey: (index) => rows?.[index]?.id ?? index,
		initialRect: { width: 0, height: INITIAL_HEIGHT },
		initialOffset,
		overscan: 2,
		directDomUpdates: false,
		observeElementOffset: (list, report) =>
			observeElementOffset(list, (offset, isScrolling) => {
				const known = isHidden(list.scrollElement) ? list.scrollOffset : null;
				report(known ?? offset, isScrolling);
			}),
		rangeExtractor(range) {
			const result = new Set(defaultRangeExtractor(range));
			for (const id of [focusedId, focusTarget]) {
				const index = id === null ? -1 : (rows?.findIndex((row) => row.id === id) ?? -1);
				if (index >= 0) result.add(index);
			}
			return [...result].sort((left, right) => left - right);
		},
	});
	const virtualItems = virtualizer.getVirtualItems();
	const lastRows = useRef(rows);
	/** Kept from before an update, because a shorter list limits scrollTop before any effect runs. */
	const lastScrollTop = useRef(initialOffset);

	// The rows on screen stay where they are when others come, move or go above them.
	useLayoutEffect(() => {
		const before = lastRows.current;
		const scrollTop = lastScrollTop.current;
		const element = viewport.current;
		if (isHidden(element)) return;
		if (element !== null && scrollTop > 0 && before !== undefined && rows !== undefined) {
			const shift = shiftOnScreen(before, rows, scrollTop, element.clientHeight);
			if (shift) element.scrollTop = scrollTop + shift * ROW_HEIGHT;
		}
		lastRows.current = rows;
		lastScrollTop.current = element?.scrollTop ?? 0;
	}, [rows]);

	useLayoutEffect(() => {
		return () => {
			if (lastRows.current !== undefined)
				place?.keep({ rows: lastRows.current, scrollTop: lastScrollTop.current });
		};
	}, [place]);

	useLayoutEffect(() => {
		if (focusTarget !== null) {
			const target = controls.current.get(focusTarget);
			if (target !== undefined && rows?.some((row) => row.id === focusTarget)) {
				target.focus({ preventScroll: true });
				setFocusTarget(null);
			} else if (!rows?.some((row) => row.id === focusTarget)) {
				setFocusTarget(null);
			}
		}
		if (focusedId !== null && !rows?.some((row) => row.id === focusedId)) {
			if (focusInside.current) section.current?.focus({ preventScroll: true });
			setFocusedId(null);
		}
	}, [focusTarget, focusedId, rows]);

	function scrollToRow(index: number): void {
		virtualizer.scrollToIndex(index, { align: "auto", behavior: "auto" });
		lastScrollTop.current = viewport.current?.scrollTop ?? 0;
	}

	const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !rows?.length) return;
		let next: number;
		switch (event.key) {
			case "ArrowDown":
				next = Math.min(index + 1, rows.length - 1);
				break;
			case "ArrowUp":
				next = Math.max(index - 1, 0);
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = rows.length - 1;
				break;
			default:
				return;
		}
		const target = rows[next];
		if (target === undefined) return;
		event.preventDefault();
		setFocusTarget(target.id);
		scrollToRow(next);
	};

	function updateQuery(value: string): void {
		setQuery(value);
		setFocusedId(null);
		setFocusTarget(null);
		if (rows?.length) scrollToRow(0);
		filterControl.current?.focus({ preventScroll: true });
	}

	let previous = -1;
	const visible = virtualItems.flatMap((item) => {
		const conversation = rows?.[item.index];
		if (conversation === undefined) return [];
		const gap = item.index - previous - 1;
		previous = item.index;
		const title = conversationTitle(conversation);
		const time = displayTime(conversation.lastMessageAt);
		return [
			gap > 0 ? <Spacer key={`gap-${conversation.id}`} rows={gap} /> : null,
			<li
				key={conversation.id}
				className="inbox-panel__row"
				aria-posinset={item.index + 1}
				aria-setsize={rows?.length}
			>
				<button
					type="button"
					className="inbox-panel__conversation"
					aria-current={conversation.id === selectedConversationId ? "true" : undefined}
					ref={(element) => {
						if (element === null) controls.current.delete(conversation.id);
						else controls.current.set(conversation.id, element);
					}}
					onFocus={() => setFocusedId(conversation.id)}
					onClick={() => intents.selectConversation(conversation.id)}
					onKeyDown={(event) => moveFocus(event, item.index)}
				>
					<strong>
						<bdi>{title.text}</bdi>
					</strong>
					<span>{conversation.channel === "email" ? "Email" : "Chat"}</span>
					<span>{conversation.read ? "Read" : "Unread"}</span>
					{conversation.archived && <span>Archived in inbox</span>}
					{conversation.channel === "chat" && conversation.channelArchived && (
						<span>Channel archived</span>
					)}
					{conversation.channel === "chat" && conversation.external && (
						<span>External channel</span>
					)}
					{conversation.channel === "chat" && conversation.shared && <span>Shared channel</span>}
					{conversation.channel === "chat" && !conversation.member && <span>Not a member</span>}
					{title.truncated && <span>Title truncated</span>}
					{time.dateTime === null ? (
						<span>{time.text}</span>
					) : (
						<time dateTime={time.dateTime}>{time.text}</time>
					)}
				</button>
			</li>,
		];
	});
	const trailing = Math.max(0, (rows?.length ?? 0) - previous - 1);

	return (
		<section
			ref={section}
			tabIndex={-1}
			className="inbox-panel"
			aria-labelledby={headingId}
			onFocusCapture={() => {
				focusInside.current = true;
			}}
			onBlurCapture={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) {
					focusInside.current = false;
					setFocusedId(null);
				}
			}}
		>
			<h2 id={headingId}>Inbox</h2>
			{data.status === "loading" ? (
				<p role="status">Loading conversations</p>
			) : data.status === "error" || rows === undefined ? (
				<div>
					<p role="alert">Conversations unavailable</p>
					{data.status === "error" && (
						<p>If this stays, update your hub. An older one can't show conversations.</p>
					)}
					<button type="button" onClick={() => intents.retry()}>
						Retry conversations
					</button>
				</div>
			) : (
				<>
					<div ref={registerFilterControls}>
						<label htmlFor={filterId}>Filter loaded conversations</label>
						<p id={filterHelpId}>Filter by subject or conversation name</p>
						<input
							id={filterId}
							ref={filterControl}
							type="search"
							value={query}
							aria-describedby={filterHelpId}
							onFocus={() => {
								setFocusedId(null);
								setFocusTarget(null);
							}}
							onChange={(event) => updateQuery(event.currentTarget.value)}
							onKeyDown={(event) => {
								if (
									event.defaultPrevented ||
									event.key !== "Escape" ||
									event.altKey ||
									event.ctrlKey ||
									event.metaKey ||
									event.shiftKey ||
									event.nativeEvent.isComposing ||
									query === ""
								)
									return;
								event.preventDefault();
								event.stopPropagation();
								updateQuery("");
							}}
						/>
						{query !== "" && (
							<button
								type="button"
								onFocus={() => {
									setFocusedId(null);
									setFocusTarget(null);
								}}
								onClick={() => updateQuery("")}
							>
								Clear filter
							</button>
						)}
					</div>
					{loadedRows?.length === 0 ? (
						<p>No conversations</p>
					) : rows.length === 0 ? (
						<p role="status">No loaded conversations match this filter.</p>
					) : (
						<div
							className="inbox-panel__viewport"
							ref={viewport}
							onScroll={(event) => {
								lastScrollTop.current = event.currentTarget.scrollTop;
							}}
						>
							<ul className="inbox-panel__items" aria-label="Conversations">
								{visible}
								{trailing > 0 && <Spacer rows={trailing} />}
							</ul>
						</div>
					)}
				</>
			)}
		</section>
	);
}

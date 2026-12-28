import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as z from "zod";
import "./fixture.css";

z.config({ jitless: true });
const [{ Conversation }, { ConversationList }] = await Promise.all([
	import("@draftyak/protocol/entities/conversation"),
	import("../src/inbox/ConversationList.tsx"),
]);

export type Mode =
	| "ready"
	| "reverse"
	| "empty"
	| "loading"
	| "error"
	| "large"
	| "duplicate"
	| "hostile"
	| "above-gone"
	| "last-gone"
	| "both-gone";
export interface Stats {
	readonly selections: number;
	readonly lastId: string | null;
	readonly retries: number;
}
declare global {
	interface Window {
		setVirtualListModeForTest?: (mode: Mode) => void;
		virtualListStatsForTest?: () => Stats;
	}
}
const id = (value: number): string => String(value).padStart(26, "0");
const hostile =
	'<img src="https://synthetic.invalid/DYTEST-image" onerror="globalThis.DYTEST_virtual_unsafe=true">';
function email(value: number, subject = `DYTEST Conversation ${value}`) {
	return Conversation.parse({
		channel: "email",
		id: id(value),
		accountId: id(2000),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: 0,
		threadId: `DYTEST-thread-${value}`,
		subject: { untrusted: true, text: subject },
		labelIds: [],
	});
}
const canonical = Array.from({ length: 1000 }, (_, index) => email(index + 1));
function Fixture(): ReactElement {
	const [mode, setMode] = useState<Mode>("ready");
	const [selected, setSelected] = useState<string | null>(id(500));
	const selections = useRef<string[]>([]);
	const retries = useRef(0);
	const items = useMemo(() => {
		if (mode === "reverse") return [...canonical].reverse();
		if (mode === "empty") return [];
		if (mode === "large") return Array.from({ length: 1500 }, (_, index) => email(index + 1));
		if (mode === "duplicate") {
			const first = canonical[0];
			if (first === undefined) throw new Error("DYTEST missing canonical row");
			return [first, first];
		}
		if (mode === "hostile") return [email(1, hostile)];
		if (mode === "above-gone") return canonical.slice(100);
		if (mode === "last-gone") return canonical.slice(0, -2);
		if (mode === "both-gone") return canonical.slice(100, -2);
		return canonical;
	}, [mode]);
	useEffect(() => {
		const update = (value: Mode): void => {
			flushSync(() => setMode(value));
		};
		const stats = (): Stats => ({
			selections: selections.current.length,
			lastId: selections.current.at(-1) ?? null,
			retries: retries.current,
		});
		window.setVirtualListModeForTest = update;
		window.virtualListStatsForTest = stats;
		document.documentElement.dataset.virtualListFixtureReady = "true";
		return () => {
			if (window.setVirtualListModeForTest === update) delete window.setVirtualListModeForTest;
			if (window.virtualListStatsForTest === stats) delete window.virtualListStatsForTest;
			delete document.documentElement.dataset.virtualListFixtureReady;
		};
	}, []);
	return (
		<main>
			<h1>Virtual conversation list fixture</h1>
			<ConversationList
				data={
					mode === "loading"
						? { status: "loading" }
						: mode === "error"
							? { status: "error" }
							: { status: "ready", items }
				}
				selectedConversationId={selected}
				intents={{
					selectConversation(value) {
						selections.current.push(value);
						setSelected(value);
					},
					retry() {
						retries.current++;
					},
				}}
			/>
		</main>
	);
}
const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing virtual list root");
const root = createRoot(element);
root.render(<Fixture />);
window.addEventListener("pagehide", function disposeOnPageHide(event) {
	if (event.persisted) return;
	window.removeEventListener("pagehide", disposeOnPageHide);
	root.unmount();
});

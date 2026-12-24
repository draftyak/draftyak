import type { OwnerSettings } from "@draftyak/protocol/entities/settings";
import { type ReactElement, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ApplicationController } from "../app/application-controller.ts";
import { OwnerSettingsField } from "./OwnerSettingsField.tsx";
import { sameSettings } from "./settings-controller.ts";
import type { OwnerSettingsState } from "./settings-state.ts";

type EditableSettings = Extract<OwnerSettingsState, { status: "ready" | "setup" }>;

export interface SettingsViewProps {
	readonly controller: Pick<ApplicationController, "getSnapshot" | "subscribe" | "retry">;
}

function progress(settings: EditableSettings, seenSave: number | undefined): string {
	if (settings.submission === "pending") return "Saving settings.";
	if (settings.refresh?.status === "pending") return "Checking the saved settings.";
	if (settings.status === "setup" ? settings.recoveredAttempt : settings.unsaved)
		return "Your last settings weren't saved. Check them and use them again.";
	if (settings.status === "setup") return "No settings are saved yet. Check these and use them.";
	return settings.saved && settings.submissionVersion !== seenSave ? "Settings saved." : "";
}

function RetryButton({
	retry,
	children,
}: {
	readonly retry: () => void | Promise<void>;
	readonly children: string;
}): ReactElement {
	return (
		// The next state shows the outcome, so a rejection has nothing to add.
		<button type="button" onClick={() => void Promise.resolve(retry()).catch(() => {})}>
			{children}
		</button>
	);
}

function Unavailable({
	unconfirmed = false,
	retry,
}: {
	readonly unconfirmed?: boolean;
	readonly retry: () => void | Promise<void>;
}): ReactElement {
	return (
		<>
			<p role="alert">
				{unconfirmed
					? "Your settings may not have been saved. What you typed is kept."
					: "Settings unavailable"}
			</p>
			<RetryButton retry={retry}>
				{unconfirmed ? "Check the saved settings" : "Retry settings"}
			</RetryButton>
		</>
	);
}

function Editor({
	settings,
	seenSave,
	onTyping,
}: {
	readonly settings: EditableSettings;
	readonly seenSave: number | undefined;
	readonly onTyping: () => void;
}): ReactElement {
	const status = useRef<HTMLParagraphElement>(null);
	const editor = useRef<HTMLDivElement>(null);
	const interrupted = useRef<HTMLElement | null>(null);
	const { value, disabled, onEdit } = settings.editor;
	const { submissionVersion: version } = settings;
	const newest = (settings.status === "ready" ? settings.unsaved : undefined) ?? value;
	/** The settings that the owner types over. Another window's save must not take that text away. */
	const [typing, setTyping] = useState<{
		readonly version: number | undefined;
		readonly over: OwnerSettings;
	}>();
	const over = typing?.version === version ? typing?.over : undefined;
	const shown = over ?? newest;
	const overtaken = over !== undefined && !sameSettings(over, newest);
	useLayoutEffect(() => {
		const { activeElement } = document;
		if (!disabled) {
			// A check leaves the fields as they were, so typing goes on. A save replaces them.
			if (interrupted.current?.isConnected && activeElement === status.current)
				interrupted.current.focus();
			interrupted.current = null;
		} else if (activeElement instanceof HTMLElement && editor.current?.contains(activeElement)) {
			// Disabled fields can't keep the keyboard focus.
			interrupted.current = activeElement;
			status.current?.focus();
		}
	}, [disabled]);
	return (
		<>
			<p ref={status} role="status" tabIndex={-1}>
				{progress(settings, seenSave) ||
					(overtaken
						? "Other settings were saved while you typed. Using these replaces them."
						: "")}
			</p>
			{settings.refresh?.status === "failed" && (
				<>
					<p role="alert">The saved settings couldn't be checked.</p>
					<RetryButton retry={settings.refresh.retry}>Check again</RetryButton>
				</>
			)}
			<div
				ref={editor}
				onChange={() => {
					onTyping();
					if (over === undefined) setTyping({ version, over: shown });
				}}
			>
				<OwnerSettingsField
					key={version}
					value={shown}
					disabled={disabled}
					onEdit={(edit) => {
						// Nothing typed is left to save then, so the fields follow the hub again.
						if (sameSettings(edit, value)) setTyping(undefined);
						onEdit(edit);
					}}
				/>
			</div>
		</>
	);
}

/** The owner's settings as the application controller publishes them. */
export function SettingsView({ controller }: SettingsViewProps): ReactElement | null {
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const heading = useRef<HTMLHeadingElement>(null);
	const focused = useRef(false);
	const settings = snapshot.status === "ready" ? snapshot.settings : undefined;
	const save =
		settings?.status === "ready" || settings?.status === "setup"
			? settings.submissionVersion
			: undefined;
	// A save is news once: not after more typing, and not after coming back to this view.
	const [seenSave, setSeenSave] = useState(save);
	if (seenSave === undefined && save !== undefined) setSeenSave(save);
	useLayoutEffect(() => {
		// The next state can remove the button or field that had the keyboard focus.
		if (focused.current && document.activeElement === document.body) heading.current?.focus();
	});
	// The controller leaves a view just before the router does.
	if (snapshot.status === "closed" || snapshot.view !== "settings") return null;
	return (
		<section
			aria-label="Settings"
			onFocus={() => {
				focused.current = true;
			}}
			onBlur={() => {
				focused.current = false;
			}}
		>
			<h2 ref={heading} tabIndex={-1}>
				Settings
			</h2>
			{snapshot.status === "unavailable" ? (
				<Unavailable retry={controller.retry} />
			) : settings === undefined || settings.status === "loading" ? (
				<p role="status">Loading settings</p>
			) : settings.status === "error" ? (
				<Unavailable unconfirmed={settings.unconfirmed} retry={settings.retry} />
			) : (
				<Editor settings={settings} seenSave={seenSave} onTyping={() => setSeenSave(save)} />
			)}
		</section>
	);
}

import { type ReactElement, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ApplicationController } from "../app/application-controller.ts";
import { OwnerSettingsField } from "./OwnerSettingsField.tsx";
import type { OwnerSettingsState } from "./settings-state.ts";

type EditableSettings = Extract<OwnerSettingsState, { status: "ready" | "setup" }>;

export interface SettingsViewProps {
	readonly controller: Pick<ApplicationController, "getSnapshot" | "subscribe" | "retry">;
}

function progress(settings: EditableSettings): string {
	if (settings.submission === "pending") return "Saving settings.";
	if (settings.refresh?.status === "pending") return "Checking the saved settings.";
	if (settings.status === "setup") {
		return settings.recoveredAttempt
			? "Your last settings weren't saved. Check them and use them again."
			: "No settings are saved yet. Check these and use them.";
	}
	return settings.submissionVersion ? "Settings saved." : "";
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

function Unavailable({ retry }: { readonly retry: () => void | Promise<void> }): ReactElement {
	return (
		<>
			<p role="alert">Settings unavailable</p>
			<RetryButton retry={retry}>Retry settings</RetryButton>
		</>
	);
}

function Editor({ settings }: { readonly settings: EditableSettings }): ReactElement {
	const status = useRef<HTMLParagraphElement>(null);
	const editor = useRef<HTMLDivElement>(null);
	const interrupted = useRef<HTMLElement | null>(null);
	const { disabled } = settings.editor;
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
				{progress(settings)}
			</p>
			{settings.refresh?.status === "failed" && (
				<>
					<p role="alert">The saved settings couldn't be checked.</p>
					<RetryButton retry={settings.refresh.retry}>Check again</RetryButton>
				</>
			)}
			<div ref={editor}>
				<OwnerSettingsField key={settings.submissionVersion} {...settings.editor} />
			</div>
		</>
	);
}

/** The owner's settings as the application controller publishes them. */
export function SettingsView({ controller }: SettingsViewProps): ReactElement | null {
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const heading = useRef<HTMLHeadingElement>(null);
	const focused = useRef(false);
	useLayoutEffect(() => {
		// The next state can remove the button or field that had the keyboard focus.
		if (focused.current && document.activeElement === document.body) heading.current?.focus();
	});
	// The controller leaves a view just before the router does.
	if (snapshot.status === "closed" || snapshot.view !== "settings") return null;
	const settings = snapshot.status === "ready" ? snapshot.settings : undefined;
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
				<Unavailable retry={settings.retry} />
			) : (
				<Editor settings={settings} />
			)}
		</section>
	);
}

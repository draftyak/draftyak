import { type ReactElement, useCallback, useLayoutEffect, useRef } from "react";
import type { EventSessionState } from "../platform/event-session.ts";

export interface LiveUpdatesStatusProps {
	readonly state: EventSessionState;
	readonly retry: () => void | Promise<void>;
}

function connectionText(state: EventSessionState): string {
	switch (state.connection.status) {
		case "idle":
			return "Live updates have not started.";
		case "connecting":
			return "Connecting live updates.";
		case "streaming":
			return "Live update stream connected.";
		case "waiting":
			return state.connection.delayMs === null
				? "Live updates paused."
				: "Reconnecting live updates.";
		case "unavailable":
			return "Live update connection unavailable.";
		case "closed":
			return "Live updates closed.";
	}
}

function connectionDetailsText(
	status: Exclude<EventSessionState["connection"]["status"], "closed">,
	reconnectScheduled: boolean,
): string {
	switch (status) {
		case "idle":
			return "The session has not attempted to connect.";
		case "connecting":
			return "The session is waiting for the stream to open.";
		case "streaming":
			return "The live update connection is open.";
		case "waiting":
			return reconnectScheduled
				? "An automatic reconnect is scheduled."
				: "The session is waiting for the current connection to finish.";
		case "unavailable":
			return "Automatic reconnect attempts have ended. Use Retry updates to try connecting again.";
	}
}

function freshnessText(state: EventSessionState): string {
	switch (state.refresh.status) {
		case "waiting":
			return "Waiting for a live update refresh.";
		case "refreshing":
			return "Refreshing data.";
		case "current":
			return state.connection.status === "streaming"
				? "Live updates current."
				: "Waiting for live updates to resume.";
		case "unavailable":
			return "Live update refresh unavailable.";
		case "closed":
			return "Live updates closed.";
	}
}

function retryIntent(retry: LiveUpdatesStatusProps["retry"]): void {
	try {
		void Promise.resolve(retry()).catch(() => {});
	} catch {
		// The session owns recovery and its next actual state.
	}
}

/** Presents one actual session's connection and refresh state without exposing its cursor. */
export function LiveUpdatesStatus({ state, retry }: LiveUpdatesStatusProps): ReactElement {
	const connectionStatus = state.connection.status;
	const closed = connectionStatus === "closed" || state.refresh.status === "closed";
	const streaming = !closed && connectionStatus === "streaming";
	const canRetry =
		!closed &&
		(connectionStatus === "waiting" ||
			connectionStatus === "unavailable" ||
			state.refresh.status === "unavailable");
	const connectionStatusElement = useRef<HTMLParagraphElement>(null);
	const refreshStatusElement = useRef<HTMLParagraphElement>(null);
	const restoreFocus = useRef(false);
	// Counts from when Retry appeared or was last pressed.
	const streamStayedOpen = useRef(true);
	// React runs a ref's cleanup before it removes the element, so the element can still have focus.
	const watchFocus = useCallback((element: HTMLElement | null) => {
		if (element === null) return;
		return () => {
			if (element.ownerDocument.activeElement === element) restoreFocus.current = true;
		};
	}, []);
	useLayoutEffect(() => {
		const restore = restoreFocus.current;
		restoreFocus.current = false;
		if (!streaming) streamStayedOpen.current = false;
		if (canRetry) return;
		const status = streamStayedOpen.current
			? refreshStatusElement.current
			: connectionStatusElement.current;
		streamStayedOpen.current = true;
		if (restore && status && status.ownerDocument.activeElement === status.ownerDocument.body)
			status.focus();
	});
	if (closed) {
		return (
			<section aria-label="Live updates">
				<p ref={connectionStatusElement} role="status" tabIndex={-1}>
					Live updates closed.
				</p>
			</section>
		);
	}
	return (
		<section aria-label="Live updates">
			<p
				ref={connectionStatusElement}
				role={connectionStatus === "unavailable" ? "alert" : "status"}
				tabIndex={-1}
			>
				{connectionText(state)}
			</p>
			<p
				ref={(element) => {
					refreshStatusElement.current = element;
					return watchFocus(element);
				}}
				role={state.refresh.status === "unavailable" ? "alert" : "status"}
				tabIndex={-1}
			>
				{freshnessText(state)}
			</p>
			{canRetry && (
				<button
					ref={watchFocus}
					type="button"
					onClick={() => {
						streamStayedOpen.current = streaming;
						retryIntent(retry);
					}}
				>
					Retry updates
				</button>
			)}
			<details>
				<summary>Connection details</summary>
				<p>{connectionDetailsText(connectionStatus, state.connection.delayMs !== null)}</p>
			</details>
		</section>
	);
}

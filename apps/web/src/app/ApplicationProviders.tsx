import { type ReactElement, useEffect, useSyncExternalStore } from "react";
import { AiRoutingScreen } from "../features/ai-routing/AiRoutingScreen.tsx";
import type { ApplicationViewProps } from "./Application.tsx";

/** The owner's AI providers, and what each account allows them. */
export function ApplicationProviders({ providers }: ApplicationViewProps): ReactElement {
	const snapshot = useSyncExternalStore(providers.subscribe, providers.getSnapshot);
	const { can, intents, open, refetch, retry } = providers;
	useEffect(() => {
		open();
		const left = new AbortController();
		// The approval window may have closed just now, after a read on its way had begun. If this read
		// fails, the snapshot says so.
		const look = (): void => {
			refetch(left.signal).catch(() => {});
		};
		window.addEventListener("focus", look);
		return () => {
			window.removeEventListener("focus", look);
			left.abort();
		};
	}, [open, refetch]);
	const again = (
		<button type="button" onClick={retry}>
			Try again
		</button>
	);
	switch (snapshot.status) {
		case "ready":
			return (
				<>
					{snapshot.stale && (
						<section aria-label="AI providers out of date">
							<p role="alert">
								Your AI providers couldn't be read again, so what you see here may be out of date.
							</p>
							{again}
						</section>
					)}
					<AiRoutingScreen
						providers={snapshot.providers}
						removed={snapshot.removed}
						accounts={snapshot.accounts}
						can={can}
						intents={intents}
					/>
				</>
			);
		case "error":
			return (
				<section aria-label="AI providers">
					<p role="alert">Your AI providers couldn't be read.</p>
					{again}
				</section>
			);
		case "unavailable":
			return (
				<section aria-label="AI providers">
					<h2>AI providers</h2>
					<p>AI providers aren't available in this version of DraftYak.</p>
				</section>
			);
		default:
			return <p role="status">Loading your AI providers.</p>;
	}
}

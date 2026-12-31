import {
	type ReactElement,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useSyncExternalStore,
} from "react";
import { AiRoutingScreen } from "../features/ai-routing/AiRoutingScreen.tsx";
import type { ApplicationViewProps } from "./Application.tsx";

function Providers({
	providers,
	view,
}: Pick<ApplicationViewProps, "providers"> & {
	readonly view: RefObject<HTMLElement | null>;
}): ReactElement {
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
	// The button is gone once the hub has answered.
	const passFocusOn = useCallback(
		(button: HTMLButtonElement) => () => {
			if (document.activeElement === button) view.current?.focus();
		},
		[view],
	);
	const again = (
		<button type="button" ref={passFocusOn} onClick={retry}>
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

/** The owner's AI providers, and what each account allows them. */
export function ApplicationProviders({ providers }: ApplicationViewProps): ReactElement {
	const view = useRef<HTMLDivElement>(null);
	return (
		<div className="application__providers" ref={view} tabIndex={-1}>
			<Providers providers={providers} view={view} />
		</div>
	);
}

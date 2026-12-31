import {
	type FocusEvent,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { AppView } from "./router.tsx";
import "./app-frame.css";

export type { AppView };

export interface LabelledView {
	readonly view: AppView;
	readonly label: string;
}

export interface AppFrameProps {
	readonly activeView: AppView;
	/** Offered after the three that every application has. */
	readonly extraViews?: readonly LabelledView[];
	readonly onNavigate: (view: AppView) => void | Promise<void>;
	readonly children: ReactNode;
}

interface NavigationBinding {
	readonly activeView: AppView;
	readonly onNavigate: AppFrameProps["onNavigate"];
}

const VIEWS: readonly LabelledView[] = [
	{ view: "inbox", label: "Inbox" },
	{ view: "review", label: "Review" },
	{ view: "settings", label: "Settings" },
];
const NO_VIEWS: readonly LabelledView[] = [];

export function AppFrame({
	activeView,
	extraViews = NO_VIEWS,
	onNavigate,
	children,
}: AppFrameProps): ReactElement {
	const views = [...VIEWS, ...extraViews];
	const mainId = useId();
	const mainRef = useRef<HTMLElement>(null);
	const generation = useRef(0);
	const currentBinding = useRef<NavigationBinding | null>(null);
	const [navigationError, setNavigationError] = useState(false);
	const [skipped, setSkipped] = useState(false);
	const validView = views.some(({ view }) => view === activeView);

	useLayoutEffect(() => {
		const binding: NavigationBinding = { activeView, onNavigate };
		currentBinding.current = binding;
		generation.current++;
		setNavigationError(false);
		return () => {
			if (currentBinding.current === binding) currentBinding.current = null;
			generation.current++;
		};
	}, [activeView, onNavigate]);

	function navigate(view: AppView): void {
		const binding = currentBinding.current;
		if (binding === null) return;
		const request = ++generation.current;
		setNavigationError(false);
		try {
			const callback = binding.onNavigate;
			void Promise.resolve(callback(view)).catch(() => {
				if (currentBinding.current === binding && generation.current === request)
					setNavigationError(true);
			});
		} catch {
			if (currentBinding.current === binding && generation.current === request)
				setNavigationError(true);
		}
	}

	function skipToContent(event: MouseEvent<HTMLAnchorElement>): void {
		if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
			return;
		}
		event.preventDefault();
		setSkipped(true);
		mainRef.current?.focus();
	}

	function leaveContent(event: FocusEvent<HTMLElement>): void {
		// It still has the focus when only the window goes to the back.
		if (document.activeElement !== event.currentTarget) setSkipped(false);
	}

	return (
		<div className="app-frame">
			<a className="app-frame__skip-link" href={`#${mainId}`} onClick={skipToContent}>
				Skip to content
			</a>
			<header className="app-frame__header">
				<h1 className="app-frame__title">DraftYak</h1>
				<nav className="app-frame__nav" aria-label="Primary views">
					<ul className="app-frame__nav-list">
						{views.map(({ view, label }) => (
							<li key={view}>
								<button
									type="button"
									className="app-frame__nav-button"
									aria-current={activeView === view ? "page" : undefined}
									onClick={() => navigate(view)}
								>
									{label}
								</button>
							</li>
						))}
					</ul>
				</nav>
			</header>
			<main
				className="app-frame__main"
				id={mainId}
				ref={mainRef}
				tabIndex={-1}
				aria-label="Workspace"
				data-skipped-to={skipped ? "" : undefined}
				onBlur={leaveContent}
			>
				<div className="app-frame__feedback">
					{navigationError && <p role="alert">Navigation unavailable. Try again.</p>}
				</div>
				<div className="app-frame__content">
					{validView ? children : <p role="alert">View unavailable</p>}
				</div>
			</main>
		</div>
	);
}

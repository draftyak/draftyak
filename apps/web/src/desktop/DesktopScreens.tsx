import {
	type FocusEvent,
	type MouseEvent,
	type ReactElement,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useSyncExternalStore,
} from "react";
import {
	AccountsScreen,
	type SignInForm,
	useSignInForm,
} from "../gmail-connection/AccountsScreen.tsx";
import { AuditScreen } from "./AuditScreen.tsx";
import { focusInView } from "./DesktopParts.tsx";
import { DevicesScreen } from "./DevicesScreen.tsx";
import type { DesktopController, DesktopFailure, DesktopSnapshot } from "./desktop-controller.ts";
import { type DesktopScreen, showsRow } from "./desktop-view.ts";
import { OwnerZoneScreen } from "./OwnerZoneScreen.tsx";
import { PluginsScreen } from "./PluginsScreen.tsx";
import { SecurityScreen } from "./SecurityScreen.tsx";
import "./desktop-screens.css";

export interface DesktopScreensProps {
	readonly controller: Pick<DesktopController, "getSnapshot" | "subscribe" | "show" | "hide">;
}

const SCREENS: readonly {
	readonly screen: DesktopScreen;
	readonly label: string;
	readonly loading: string;
}[] = [
	{ screen: "devices", label: "Devices", loading: "Loading devices." },
	{ screen: "accounts", label: "Accounts", loading: "Loading accounts." },
	{ screen: "plugins", label: "Plugins", loading: "Loading plugins." },
	{ screen: "security", label: "Security", loading: "Loading the security status." },
	{ screen: "audit", label: "Audit log", loading: "Loading the audit log." },
	{ screen: "settings", label: "Time zone", loading: "Loading the time zone." },
];
const FAILURES: Readonly<Record<DesktopFailure, string>> = {
	NOT_CONFIRMED:
		"This device is not confirmed, so the hub shows it nothing here. Security shows its status.",
	FORBIDDEN: "The hub does not let this device see this.",
	NOT_PROVIDED: "This hub does not provide this information yet.",
	INVALID_DATA: "The hub's answer failed its checks, so it is not shown.",
	UNAVAILABLE: "The hub cannot answer this now. It may be locked or still starting.",
	UNREACHABLE: "The hub does not answer. It may be stopped, or the connection to it is lost.",
};

function statusText({ status, view, pageNumber }: DesktopSnapshot, loading: string): string {
	if (status === "loading") return loading;
	if (status === "closed") return "These screens are closed.";
	switch (view?.screen) {
		case "devices":
			return `Page ${pageNumber}. Devices on this page: ${view.page.devices.length}.`;
		case "accounts":
			return `Page ${pageNumber}. Accounts on this page: ${view.page.accounts.length}.`;
		case "audit":
			return `Page ${pageNumber}. Events on this page: ${view.page.events.length}.`;
		case "plugins":
			return `Plugins the hub reports: ${view.list.plugins.length}.`;
		case "security":
			return "The hub reported its security status.";
		case "settings":
			if (view.settings.status === "error") return "";
			return view.settings.status === "setup"
				? "The hub reported no saved time zone."
				: "The hub reported its time zone.";
		default:
			return "";
	}
}

function ScreenContent({
	snapshot,
	form,
}: {
	readonly snapshot: DesktopSnapshot;
	readonly form: SignInForm;
}): ReactElement | null {
	const { access, view } = snapshot;
	if (access === null) return null;
	switch (view?.screen) {
		case "devices":
			return <DevicesScreen snapshot={snapshot} page={view.page} />;
		case "accounts":
			return (
				<AccountsScreen
					snapshot={snapshot}
					page={view.page}
					flow={view.flow}
					mailboxes={view.mailboxes}
					form={form}
				/>
			);
		case "plugins":
			return <PluginsScreen snapshot={snapshot} list={view.list} />;
		case "security":
			return <SecurityScreen access={access} scheduling={view.scheduling} />;
		case "audit":
			return <AuditScreen page={view.page} />;
		case "settings":
			return (
				<OwnerZoneScreen
					settings={view.settings}
					mayChange={access.capabilities.includes("admin")}
				/>
			);
		default:
			return null;
	}
}

function Pages({ snapshot }: { readonly snapshot: DesktopSnapshot }): ReactElement | null {
	const { canNext, canPrevious, limitReached, nextPage, pageNumber, previousPage, view } = snapshot;
	if (view?.screen !== "devices" && view?.screen !== "accounts" && view?.screen !== "audit")
		return null;
	if (pageNumber === 1 && view.page.nextId === null) return null;
	return (
		<nav aria-label="Pages" className="desktop-screens__pages">
			<button type="button" aria-disabled={!canPrevious} onClick={previousPage}>
				Previous page
			</button>
			<button type="button" aria-disabled={!canNext} onClick={nextPage}>
				Next page
			</button>
			{limitReached && <p>More entries exist, but this list ends here.</p>}
		</nav>
	);
}

/** Moves focus to the target when an update removed the control that had it. */
function useFocusFallback(target: () => HTMLElement | null): {
	readonly onFocus: (event: FocusEvent) => void;
	readonly onBlur: (event: FocusEvent) => void;
	readonly onClickCapture: (event: MouseEvent) => void;
} {
	const focused = useRef<Element | null>(null);
	useLayoutEffect(() => {
		if (focused.current === null || focused.current.isConnected) return;
		const { activeElement, body } = focused.current.ownerDocument;
		focused.current = null;
		// After a press that gave the button no focus, the owner may already type elsewhere.
		if (activeElement === null || activeElement === body) focusInView(target());
	});
	return {
		onFocus(event) {
			focused.current = event.target;
		},
		onBlur(event) {
			// Only the window lost focus, as it does to the review window: the control keeps it.
			if (event.target.ownerDocument.activeElement === event.target) return;
			focused.current = null;
		},
		onClickCapture({ currentTarget, target }) {
			// WebKit does not focus a button that the mouse presses.
			const pressed = target instanceof Element ? target.closest("button") : null;
			if (pressed !== null) focused.current = pressed;
			else if (focused.current !== currentTarget.ownerDocument.activeElement)
				focused.current = null;
		},
	};
}

/** The devices, accounts, plugins, security, audit and time zone screens of the desktop app. */
export function DesktopScreens({ controller }: DesktopScreensProps): ReactElement {
	const headingId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const section = useRef<HTMLElement>(null);
	const { onBlur, onClickCapture, onFocus } = useFocusFallback(
		() => section.current?.querySelector<HTMLElement>("[data-step-heading]") ?? heading.current,
	);
	const subscribe = useCallback((notify: () => void) => controller.subscribe(notify), [controller]);
	const getSnapshot = useCallback(() => controller.getSnapshot(), [controller]);
	const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	useEffect(() => {
		controller.show();
		return () => controller.hide();
	}, [controller]);

	const { failure, review, screen, signIn, status, view } = snapshot;
	const form = useSignInForm(signIn.started);
	const shown = SCREENS.find((each) => each.screen === screen);
	const failed = status === "failed";
	const rowGone = status === "ready" && review !== null && !showsRow(view, review.rowId);
	return (
		<div className="desktop-screens" onClickCapture={onClickCapture}>
			<nav aria-label="Desktop screens">
				<ul className="desktop-screens__nav-list">
					{SCREENS.map(({ screen: target, label }) => (
						<li key={target}>
							<button
								type="button"
								aria-current={target === screen ? "page" : undefined}
								onClick={() => controller.show(target)}
							>
								{label}
							</button>
						</li>
					))}
				</ul>
			</nav>
			<section
				ref={section}
				aria-labelledby={headingId}
				className="desktop-screens__screen"
				onFocus={onFocus}
				onBlur={onBlur}
			>
				<div className="desktop-screens__header">
					<h2 id={headingId} ref={heading} tabIndex={-1}>
						{shown?.label}
					</h2>
					<button
						type="button"
						aria-disabled={status !== "ready" && !failed}
						onClick={snapshot.reload}
					>
						{failed ? "Try again" : "Refresh"}
					</button>
				</div>
				<p role="status">
					{statusText(snapshot, shown?.loading ?? "")}
					{rowGone && " The entry you chose is no longer here."}
				</p>
				{failure !== null && (
					<p role="alert">
						{FAILURES[failure]}
						{screen === "accounts" && form.draft !== null && " What you entered is kept."}
					</p>
				)}
				<div aria-busy={status === "loading"}>
					<ScreenContent snapshot={snapshot} form={form} />
				</div>
				<Pages snapshot={snapshot} />
			</section>
		</div>
	);
}

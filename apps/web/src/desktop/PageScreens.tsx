import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	type ReactElement,
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { SnapshotStore } from "../platform/snapshot-store.ts";
import { RestoreOffer } from "../recovery/RestoreOffer.tsx";
import { SetupFrame } from "../setup/SetupFrame.tsx";
import { SetupScreen, type SetupScreenProps, type SetupShell } from "../setup/SetupScreen.tsx";
import { callFailureText } from "./call-failures.ts";
import { useFocusFallback } from "./focus-fallback.ts";
import type { HubTrouble } from "./leased-bridge.ts";
import type { PageController } from "./page-controller.ts";
import { mayChooseAgain, type PageScreen, type PageState, screenOf } from "./page-state.ts";
import {
	CHOICE_HELP,
	LEAVE_HUB,
	RESTORE,
	type StatusAction,
	type StatusText,
	statusText,
} from "./page-text.ts";
import { refusalText } from "./shell-refusals.ts";
import { type UnsavedSource, UnsavedTexts } from "./UnsavedTexts.tsx";
import "./page-screens.css";

/** Where the hub runs. Each showing starts anew, so an earlier choice never looks saved. */
export function ChooseScreen(props: SetupScreenProps): ReactElement {
	const [queries] = useState(() => new QueryClient());
	return (
		<QueryClientProvider client={queries}>
			<SetupScreen {...props} />
		</QueryClientProvider>
	);
}

/** What the last press led to. The line is always there, so that a new text is read out. */
function ActionReport({
	page: { running, outcome },
	actions,
}: {
	readonly page: PageState;
	readonly actions: readonly StatusAction[];
}): ReactElement {
	const pressed = actions.find(({ command }) => command === (running ?? outcome)?.command);
	const refusal = pressed === undefined ? null : (outcome?.refusal ?? null);
	return (
		<>
			<p role="status">{refusal === null && (running ? pressed?.running : pressed?.done)}</p>
			{refusal !== null && (
				<p className="page-screen__alert" role="alert">
					{refusalText(refusal)} Code: <code>{refusal}</code>
				</p>
			)}
		</>
	);
}

/** One button for each action, the likeliest help first, and what came of the last press. */
function Actions({
	page,
	actions,
	controller,
}: {
	readonly page: PageState;
	readonly actions: readonly StatusAction[];
	readonly controller: PageController;
}): ReactElement {
	return (
		<>
			{actions.map(({ command, label }, index) => (
				<button
					key={command}
					type="button"
					className={index === 0 ? "setup-screen__save" : "page-screen__link"}
					aria-disabled={page.running !== null}
					onClick={() => controller.run(command)}
				>
					{label}
				</button>
			))}
			<ActionReport page={page} actions={actions} />
		</>
	);
}

const WITH_CODE: readonly PageScreen[] = ["off", "waiting", "failed", "locked", "changed"];

function StatusScreen({
	page,
	text: { title, paragraphs, problem, actions = [] },
	controller,
	unsaved,
}: {
	readonly page: PageState;
	readonly text: StatusText;
	readonly controller: PageController;
	readonly unsaved: UnsavedSource;
}): ReactElement {
	const titleId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const { onBlur, onFocus } = useFocusFallback(heading);
	const screen = screenOf(page);
	const code = WITH_CODE.includes(screen) ? page.shell?.code : null;
	const role = actions.length === 0 ? "status" : undefined;
	return (
		<SetupFrame>
			<main
				className="setup-screen__main page-screen"
				aria-labelledby={titleId}
				onFocus={onFocus}
				onBlur={onBlur}
			>
				<div className="setup-screen__panel">
					<h1 id={titleId} ref={heading} tabIndex={-1}>
						{title}
					</h1>
					<div className="page-screen__text" role={problem ? "alert" : role}>
						{paragraphs.map((paragraph) => (
							<p key={paragraph}>{paragraph}</p>
						))}
						{code != null && (
							<p>
								Code: <code>{code}</code>
							</p>
						)}
					</div>
					{page.unanswered && page.shell !== null && (
						<p role="status">The app didn't answer the last question. This window asks again.</p>
					)}
					{actions.length > 0 && <Actions page={page} actions={actions} controller={controller} />}
					{mayChooseAgain(page) && (
						<button
							type="button"
							className="page-screen__link"
							aria-disabled={page.running !== null}
							onClick={controller.chooseAgain}
						>
							Choose again where your hub runs
						</button>
					)}
					{problem && <UnsavedTexts source={unsaved} />}
				</div>
			</main>
		</SetupFrame>
	);
}

/** Moves the focus to the heading of a screen that replaced another one. */
function useFocusOnChange(
	container: RefObject<HTMLElement | null>,
	screen: PageScreen,
	title: string | undefined,
): void {
	const shown = useRef({ screen, title });
	useLayoutEffect(() => {
		const before = shown.current;
		shown.current = { screen, title };
		// The page opens with the first answer, which takes the focus from nobody.
		if (before.screen === "reading") return;
		if (before.screen === screen && before.title === title) return;
		const heading = container.current?.querySelector("h1");
		if (heading === null || heading === undefined) return;
		heading.tabIndex = -1;
		heading.focus();
	}, [container, screen, title]);
}

type TroubleSource = Pick<SnapshotStore<HubTrouble>, "getSnapshot" | "subscribe">;

/** Says above the application why the hub doesn't answer it. The line is there before its words. */
function HubNotice({
	source,
	page,
	controller,
}: {
	readonly source: TroubleSource;
	readonly page: PageState;
	readonly controller: PageController;
}): ReactElement {
	const trouble = useSyncExternalStore(source.subscribe, source.getSnapshot);
	return (
		<>
			<div className="page-notice" role="status">
				{trouble !== null && (
					<p>
						{callFailureText(trouble.code)}
						{trouble.code !== null && (
							<>
								{" "}
								Code: <code>{trouble.code}</code>
							</>
						)}
					</p>
				)}
			</div>
			{trouble !== null && page.shell?.mode === "connect" && (
				<div className="page-help page-leave">
					<p>
						If that hub is gone or has a new address, let this computer forget it and connect again.
					</p>
					<Actions page={page} actions={LEAVE_HUB} controller={controller} />
				</div>
			)}
		</>
	);
}

/** The screens before the application. While that is shown, only a notice about its hub is here. */
export function PageScreens({
	controller,
	trouble,
	unsaved,
}: {
	readonly controller: PageController;
	readonly trouble: TroubleSource;
	readonly unsaved: UnsavedSource;
}): ReactElement {
	const page = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const container = useRef<HTMLDivElement>(null);
	const screen = screenOf(page);
	const text = statusText(page);
	const [setupShell] = useState<SetupShell>(() => ({
		// Only shown while there is no choice, or to replace the last one.
		state: async () => ({ mode: null }),
		selectMode: controller.selectMode,
	}));
	useFocusOnChange(container, screen, text?.title);
	return (
		<div ref={container}>
			{screen === "choose" && (
				<ChooseScreen
					shell={setupShell}
					// While the owner chooses again, the code is still about the hub of the last choice.
					problem={page.choosing ? null : (page.shell?.code ?? null)}
					helpFor={(code) =>
						code === "HUB_MODE_DAMAGED" && (
							<div className="page-help">
								<Actions page={page} actions={CHOICE_HELP} controller={controller} />
							</div>
						)
					}
					otherwise={
						<RestoreOffer
							action={RESTORE.label}
							busy={page.running !== null}
							onOpen={() => controller.run(RESTORE.command)}
						>
							<ActionReport page={page} actions={[RESTORE]} />
						</RestoreOffer>
					}
				/>
			)}
			{text !== null && (
				<StatusScreen
					key={text.title}
					page={page}
					text={text}
					controller={controller}
					unsaved={unsaved}
				/>
			)}
			{screen === "application" && (
				<HubNotice source={trouble} page={page} controller={controller} />
			)}
		</div>
	);
}

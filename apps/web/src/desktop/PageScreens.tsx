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
import { SetupFrame } from "../setup/SetupFrame.tsx";
import { SetupScreen, type SetupShell } from "../setup/SetupScreen.tsx";
import type { PageController } from "./page-controller.ts";
import { mayChooseAgain, type PageScreen, type PageState, screenOf } from "./page-state.ts";
import { type StatusAction, type StatusText, statusText } from "./page-text.ts";
import "./page-screens.css";

/** Where the hub runs. Each showing starts anew, so an earlier choice never looks saved. */
export function ChooseScreen({ shell }: { readonly shell: SetupShell | null }): ReactElement {
	const [queries] = useState(() => new QueryClient());
	return (
		<QueryClientProvider client={queries}>
			<SetupScreen shell={shell} />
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
					That didn't work. Try again. Code: <code>{refusal}</code>
				</p>
			)}
		</>
	);
}

const WITH_CODE: readonly PageScreen[] = ["off", "waiting", "failed", "locked", "changed"];

function StatusScreen({
	page,
	text: { title, paragraphs, problem, actions = [] },
	controller,
}: {
	readonly page: PageState;
	readonly text: StatusText;
	readonly controller: PageController;
}): ReactElement {
	const titleId = useId();
	const screen = screenOf(page);
	const code = WITH_CODE.includes(screen) ? page.shell?.code : null;
	const role = actions.length === 0 ? "status" : undefined;
	return (
		<SetupFrame>
			<main className="setup-screen__main page-screen" aria-labelledby={titleId}>
				<div className="setup-screen__panel">
					<h1 id={titleId} tabIndex={-1}>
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
					{actions.length > 0 && <ActionReport page={page} actions={actions} />}
					{screen === "unreadable" && (
						<button type="button" className="setup-screen__save" onClick={controller.refresh}>
							Ask again
						</button>
					)}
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

/** The screens before the application. While that is shown, there is nothing here. */
export function PageScreens({ controller }: { readonly controller: PageController }): ReactElement {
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
			{screen === "choose" && <ChooseScreen shell={setupShell} />}
			{text !== null && (
				<StatusScreen key={text.title} page={page} text={text} controller={controller} />
			)}
		</div>
	);
}

import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactElement, type ReactNode, useId, useState } from "react";
import type { ShellMode, ShellState } from "../desktop/desktop-bridge.ts";
import { failureText } from "../desktop/shell-failures.ts";
import { refusalCode, refusalText } from "../desktop/shell-refusals.ts";
import { SetupFrame } from "./SetupFrame.tsx";

const SHELL_STATE = ["shell-state"] as const;

const MODES = [
	{
		mode: "hub",
		label: "On this computer",
		description: "Keep your hub and inbox data together on this computer.",
		note: "A home for your inbox",
	},
	{
		mode: "connect",
		label: "Connect to my hub",
		description: "Use a hub you have already set up on another computer.",
		note: "Your workspace, wherever you are",
	},
] as const;

const SAVED: Readonly<Record<ShellMode, string>> = {
	hub: "This computer",
	connect: "Connect to a hub",
};

function ModeIcon({ mode }: { readonly mode: ShellMode }): ReactElement {
	return (
		<svg aria-hidden="true" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6">
			{mode === "hub" ? (
				<>
					<rect x="4" y="5" width="24" height="17" rx="3" />
					<path d="M11 27h10M16 22v5M4 18h24" />
				</>
			) : (
				<>
					<rect x="3" y="10" width="9" height="14" rx="2" />
					<rect x="20" y="5" width="9" height="14" rx="2" />
					<path d="M12 14h5m-3-3 3 3-3 3M20 23h-5m3-3-3 3 3 3" />
				</>
			)}
		</svg>
	);
}

/** The native app's part in the choice. The rest of its state is not this screen's business. */
export interface SetupShell {
	state(): Promise<Pick<ShellState, "mode">>;
	/** Resolves only when the native app answers that it now holds this mode. */
	selectMode(mode: ShellMode): Promise<Pick<ShellState, "mode">>;
}

export interface SetupScreenProps {
	/** Null in a browser, where nothing can hold the choice. */
	readonly shell: SetupShell | null;
	/** The native app's code for what went wrong before, such as with the hub of the last choice. */
	readonly problem?: string | null;
	/** What else the host offers after a choice that was refused with this code. */
	readonly helpFor?: (code: string) => ReactNode;
	/** Another way to a hub than the choice. */
	readonly otherwise?: ReactNode;
}

function Problem({ text, code }: { readonly text: string; readonly code: string }): ReactElement {
	return (
		<div className="setup-screen__alert" role="alert">
			<p>
				{text} Code: <code>{code}</code>
			</p>
		</div>
	);
}

/** The first screen: where the hub runs. A choice counts once the native app confirms it. */
export function SetupScreen({
	shell,
	problem = null,
	helpFor,
	otherwise,
}: SetupScreenProps): ReactElement {
	const titleId = useId();
	const questionId = useId();
	const queries = useQueryClient();
	const [picked, setPicked] = useState<ShellMode | null>(null);
	// This computer answers, so being offline must not hold a call back.
	const state = useQuery({
		queryKey: SHELL_STATE,
		queryFn: shell === null ? skipToken : () => shell.state(),
		networkMode: "always",
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	const choice = useMutation({
		mutationFn: (mode: ShellMode) =>
			shell?.selectMode(mode) ?? Promise.reject(new Error("Shell unavailable")),
		networkMode: "always",
		onSuccess: (next) => {
			queries.setQueryData(SHELL_STATE, next);
			setPicked(null);
		},
	});
	const saved = state.data?.mode ?? null;
	const selected = picked ?? saved;
	const loading = shell !== null && state.isPending;
	const disabled = shell === null || loading || state.isError;
	const saving = choice.isPending;
	const refusal = choice.isError ? refusalCode(choice.error) : null;

	return (
		<SetupFrame>
			<main className="setup-screen__main" aria-labelledby={titleId}>
				<div className="setup-screen__welcome">
					<p className="setup-screen__eyebrow">A little space to focus</p>
					<h1 id={titleId}>
						An inbox that feels
						<br />a little more <em>yours.</em>
					</h1>
					<p>
						Your hub keeps your inbox and drafts together. Choose where it lives. Every send stays
						in your hands.
					</p>
				</div>
				<section
					className="setup-screen__panel"
					aria-labelledby={questionId}
					aria-busy={loading || saving}
				>
					<div className="setup-screen__question">
						<div>
							<p className="setup-screen__step">Your workspace</p>
							<h2 id={questionId}>Where will your hub run?</h2>
						</div>
						<p className="setup-screen__badge">01 / Setup</p>
					</div>
					<fieldset className="setup-screen__modes" disabled={disabled || saving}>
						<legend className="setup-screen__hidden">Choose where your hub runs</legend>
						{MODES.map(({ mode, label, description, note }) => (
							<label className="setup-screen__mode" key={mode}>
								<input
									className="setup-screen__hidden"
									type="radio"
									name="hub-mode"
									value={mode}
									checked={selected === mode}
									onChange={() => {
										setPicked(mode);
										choice.reset();
									}}
								/>
								<span className="setup-screen__mode-top">
									<span className="setup-screen__icon">
										<ModeIcon mode={mode} />
									</span>
									<span className="setup-screen__radio" aria-hidden="true" />
								</span>
								<strong>{label}</strong>
								<span className="setup-screen__description">{description}</span>
								<span className="setup-screen__note">{note}</span>
							</label>
						))}
					</fieldset>
					<div className="setup-screen__footer">
						<div className="setup-screen__status" aria-live="polite">
							{shell === null ? (
								<p>Open the desktop app to save your choice.</p>
							) : loading ? (
								<p>Reading your choice…</p>
							) : state.isError ? (
								<p>You can’t change this choice yet.</p>
							) : saved === null ? (
								<p>You can change this choice.</p>
							) : (
								<p>
									{SAVED[saved]}
									<small>Saved for this session</small>
								</p>
							)}
						</div>
						<button
							type="button"
							className="setup-screen__save"
							disabled={disabled || selected === null || selected === saved}
							// The button keeps the focus, which it would lose if it were disabled.
							aria-disabled={saving}
							onClick={() => {
								if (selected !== null && !saving) choice.mutate(selected);
							}}
						>
							{saving ? "Saving…" : refusal === null ? "Save choice" : "Try again"}
							<span aria-hidden="true">↗</span>
						</button>
					</div>
					{state.isError && (
						<div className="setup-screen__alert" role="alert">
							<p>We couldn’t read your choice. Try again.</p>
							<button type="button" onClick={() => void state.refetch()}>
								Retry
							</button>
						</div>
					)}
					{refusal === null ? (
						problem !== null && <Problem text={failureText(problem)} code={problem} />
					) : (
						<>
							<Problem text={`Your choice wasn't saved. ${refusalText(refusal)}`} code={refusal} />
							{helpFor?.(refusal)}
						</>
					)}
					{otherwise}
				</section>
				<p className="setup-screen__privacy">
					<svg
						aria-hidden="true"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.3"
					>
						<rect x="3" y="7" width="10" height="7" rx="2" />
						<path d="M5 7V5a3 3 0 0 1 6 0v2" />
					</svg>
					Your hub keeps your conversations. Your decisions stay yours.
				</p>
			</main>
		</SetupFrame>
	);
}

import { type ReactElement, useId, useState } from "react";
import {
	type InstallStep,
	readInstallStep,
	SCOPE_MEANINGS,
	type SlackScope,
} from "./install-step.ts";

type Action = void | Promise<void>;
export interface SlackInstallProps {
	/** The hub's answer to what comes next; anything unexpected in it hides every step. */
	readonly step: unknown;
	readonly onDisclosureRead: (version: number) => Action;
	/** Opens the link in the owner's browser; called only for a click. */
	readonly onOpenLink: (link: string) => Action;
	readonly onCheckAgain: () => Action;
}

export function SlackInstall({ step, ...actions }: SlackInstallProps): ReactElement {
	const heading = useId();
	const current = readInstallStep(step);
	return (
		<section aria-labelledby={heading}>
			<h2 id={heading}>Connect Slack</h2>
			{current === null ? (
				<p role="alert">Slack setup is unavailable.</p>
			) : (
				<Steps key={JSON.stringify(current)} step={current} {...actions} />
			)}
		</section>
	);
}

function Steps({
	step,
	onDisclosureRead,
	onOpenLink,
	onCheckAgain,
}: Omit<SlackInstallProps, "step"> & { readonly step: InstallStep }): ReactElement {
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	async function run(action: () => Action): Promise<void> {
		setPending(true);
		setFailed(false);
		try {
			await action();
		} catch {
			setFailed(true);
		}
		setPending(false);
	}
	return (
		<>
			<h3>Before you connect</h3>
			<ul>
				{step.disclosure.text.map((line) => (
					<li key={line}>{line}</li>
				))}
			</ul>
			{step.step === "disclosure" ? (
				<button
					type="button"
					disabled={pending}
					onClick={() => void run(() => onDisclosureRead(step.disclosure.version))}
				>
					I have read this
				</button>
			) : (
				<>
					<NextStep step={step} />
					{step.step !== "confirm" && (
						<>
							<h3>Your Slack app</h3>
							<p>
								DraftYak connects through a Slack app that you create and own. The button opens
								Slack in your browser with the settings filled in. Create the app there, then
								install it to your workspace. It asks for these permissions:
							</p>
							<ScopeList scopes={step.scopes} />
							<button
								type="button"
								disabled={pending}
								onClick={() => void run(() => onOpenLink(step.link))}
							>
								Create the app in Slack
							</button>
							<h3>Its tokens</h3>
							<p>
								In Slack, copy the user token from OAuth &amp; Permissions and generate an app-level
								token with <code>connections:write</code> under Basic Information. Enter tokens only
								in the DraftYak command line or the approval window, never in this web app. The
								suggested account name is {step.alias}.
							</p>
						</>
					)}
					<button type="button" disabled={pending} onClick={() => void run(onCheckAgain)}>
						Check again
					</button>
				</>
			)}
			{pending && <p role="status">Please wait.</p>}
			{failed && <p role="alert">That did not work. Try again.</p>}
		</>
	);
}

function NextStep({
	step,
}: Readonly<{ step: Exclude<InstallStep, { step: "disclosure" }> }>): ReactElement | null {
	switch (step.step) {
		case "create_app":
			return null;
		case "check_failed":
			return (
				<p role="status">
					Slack did not confirm the token, so nothing was connected. Check again, or enter the token
					again.
				</p>
			);
		case "replace_token":
			return (
				<p role="status">
					{step.reason === "revoked"
						? "The Slack token was revoked or the app was removed. Install the app again and enter its new token."
						: "The Slack token has expired. Create a new one in Slack and enter it."}
				</p>
			);
		case "fix_scopes":
			return (
				<div role="status">
					{step.missing.length > 0 && (
						<>
							<p>The Slack token is missing these permissions:</p>
							<ScopeList scopes={step.missing} />
						</>
					)}
					<p>
						{step.extra
							? "The token allows more than DraftYak asks for. Create a new app with the button below and enter its token."
							: "Add them to the app's user token scopes in Slack, install the app again and enter the token again."}
					</p>
				</div>
			);
		case "confirm":
			return (
				<p role="status">
					Slack accepted the token for workspace <bdi>{step.workspace}</bdi> and member{" "}
					<bdi>{step.user}</bdi>. If both are yours, approve the account {step.alias} in the command
					line or the approval window.
				</p>
			);
	}
}

function ScopeList({ scopes }: Readonly<{ scopes: readonly SlackScope[] }>): ReactElement {
	return (
		<ul>
			{scopes.map((scope) => (
				<li key={scope}>
					<code>{scope}</code>: {SCOPE_MEANINGS[scope]}
				</li>
			))}
		</ul>
	);
}

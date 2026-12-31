import type { Account } from "@draftyak/protocol/entities/account";
import {
	type FormEvent,
	type ReactElement,
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Fact, focusInView, ignoreSecondPress } from "../desktop/DesktopParts.tsx";
import type { DesktopSnapshot } from "../desktop/desktop-controller.ts";
import { GMAIL_HISTORY_DAYS } from "./gmail-records.ts";
import {
	GOOGLE_APP_MEANINGS,
	GOOGLE_APP_STATES,
	GOOGLE_APPS,
	MODE_MEANINGS,
	MODES,
	REFUSALS,
} from "./gmail-texts.ts";
import {
	GMAIL_DISCLOSURE_VERSION,
	move,
	problemsOf,
	type SignInDraft,
	type SignInProblems,
	type SignInStep,
	startOf,
	stepsOf,
} from "./sign-in-draft.ts";

export interface SignInWizardProps {
	readonly snapshot: DesktopSnapshot;
	readonly draft: SignInDraft;
	/** Names of the accounts on this page. The hub checks a new name against all of them. */
	readonly taken: readonly string[];
	/** Set by a press that opens this and stays on the screen, so the focus has to be moved. */
	readonly opened: RefObject<boolean>;
	readonly onChange: (draft: SignInDraft) => void;
	readonly onClose: () => void;
}

const TITLES: Readonly<Record<SignInStep, string>> = {
	access: "What the hub may do",
	mailbox: "History and name",
	"google-app": "Your Google app",
	disclosure: "Before you go to Google",
};
const ACCOUNT_MODES: readonly Account["mode"][] = ["full", "read_only"];

// GMAIL_DISCLOSURE_VERSION names this text.
const DISCLOSURE_COPY: readonly string[] = [
	"The hub keeps a copy of this mailbox on its own computer: mail that is at most seven days old " +
		"when the hub finds it, up to 5 MB each and 1,000 mails or 256 MB in a week.",
	"It notes only the date, size and labels of all other mail from the days you chose on, " +
		"and does not show that mail here.",
];
const DISCLOSURE: Readonly<Record<Account["mode"], readonly string[]>> = {
	full: [
		"It sends only what you approve, and it can archive, label and mark messages as you ask.",
		"A message you schedule stays on the hub's computer, with its attachments, until it is sent, " +
			"and the hub keeps what it sent.",
	],
	read_only: [
		"It asks Google for reading only, so it cannot send, schedule or organize anything there.",
	],
};
const DISCLOSURE_END: readonly string[] = [
	"If Google ends the permission, the hub deletes its copy on the date shown at the account, " +
		"unless you sign in again before that.",
	"When you disconnect the mailbox, the hub deletes its copy and asks Google to end the permission.",
];

interface ChoicesProps<Value extends string> {
	readonly name: string;
	readonly legend: string;
	readonly values: readonly Value[];
	readonly labels: Readonly<Record<Value, string>>;
	readonly meanings: Readonly<Record<Value, string>>;
	readonly chosen: Value | null;
	readonly problem?: string | undefined;
	readonly onChoose: (value: Value) => void;
}
function Choices<Value extends string>({
	name,
	legend,
	values,
	labels,
	meanings,
	chosen,
	problem,
	onChoose,
}: ChoicesProps<Value>): ReactElement {
	const id = useId();
	return (
		<fieldset aria-describedby={problem === undefined ? undefined : `${id}-problem`}>
			<legend>{legend}</legend>
			<div className="gmail-connection__choices">
				{values.map((value) => (
					<div key={value} className="gmail-connection__choice">
						<input
							id={`${id}-${value}`}
							type="radio"
							name={name}
							checked={value === chosen}
							aria-describedby={`${id}-${value}-meaning`}
							onChange={() => onChoose(value)}
						/>
						<label htmlFor={`${id}-${value}`}>{labels[value]}</label>
						<p id={`${id}-${value}-meaning`}>{meanings[value]}</p>
					</div>
				))}
				{problem !== undefined && (
					<p id={`${id}-problem`} role="alert">
						{problem}
					</p>
				)}
			</div>
		</fieldset>
	);
}

function TextField({
	name,
	label,
	help,
	value,
	problem,
	numeric = false,
	onChange,
}: {
	readonly name: string;
	readonly label: string;
	readonly help: string;
	readonly value: string;
	readonly problem: string | undefined;
	readonly numeric?: boolean;
	readonly onChange: (value: string) => void;
}): ReactElement {
	const id = useId();
	return (
		<div className="gmail-connection__field">
			<label htmlFor={id}>{label}</label>
			<input
				id={id}
				type="text"
				name={name}
				value={value}
				inputMode={numeric ? "numeric" : "text"}
				autoCapitalize="none"
				autoComplete="off"
				spellCheck={false}
				aria-invalid={problem !== undefined}
				aria-describedby={problem === undefined ? `${id}-help` : `${id}-help ${id}-problem`}
				onChange={(event) => onChange(event.currentTarget.value)}
			/>
			<p id={`${id}-help`}>{help}</p>
			{problem !== undefined && (
				<p id={`${id}-problem`} role="alert">
					{problem}
				</p>
			)}
		</div>
	);
}

function StepFields({
	draft,
	problems,
	onChange,
}: {
	readonly draft: SignInDraft;
	readonly problems: SignInProblems;
	readonly onChange: (draft: SignInDraft) => void;
}): ReactElement {
	switch (draft.step) {
		case "access":
			return (
				<Choices
					name="mode"
					legend="Choose the access"
					values={ACCOUNT_MODES}
					labels={MODES}
					meanings={MODE_MEANINGS}
					chosen={draft.mode}
					onChoose={(mode) => onChange({ ...draft, mode })}
				/>
			);
		case "mailbox":
			return (
				<>
					<TextField
						name="days"
						label="Days of history"
						help={`How far back the hub notes the date, size and labels of your mail, from ${GMAIL_HISTORY_DAYS.min} to ${GMAIL_HISTORY_DAYS.max} days. The mail shown here starts with the last seven days, whatever you choose.`}
						value={draft.days}
						problem={problems.days}
						numeric
						onChange={(days) => onChange({ ...draft, days })}
					/>
					<TextField
						name="alias"
						label="Name for the account (optional)"
						help="Small letters, digits and hyphens. Leave it empty and the hub picks one, such as gmail-1."
						value={draft.alias}
						problem={problems.alias}
						onChange={(alias) => onChange({ ...draft, alias })}
					/>
				</>
			);
		case "google-app":
			return (
				<>
					<p>
						DraftYak signs in through a Google app of your own. You need its client file: an OAuth
						client of the type "Desktop app", downloaded as JSON from the Google Cloud console.
					</p>
					<p>
						You choose that file later in the desktop app's own window. Never paste what is in it.
					</p>
					<Choices
						name="googleApp"
						legend="Is your Google app in testing or published?"
						values={GOOGLE_APP_STATES}
						labels={GOOGLE_APPS}
						meanings={GOOGLE_APP_MEANINGS}
						chosen={draft.googleApp}
						problem={problems.googleApp}
						onChoose={(googleApp) => onChange({ ...draft, googleApp })}
					/>
				</>
			);
		case "disclosure":
			return <Disclosure draft={draft} />;
	}
}

function Disclosure({ draft }: { readonly draft: SignInDraft }): ReactElement {
	const { account, alias, days, googleApp, mode } = draft;
	return (
		<>
			<dl>
				<Fact term="Access">{MODES[mode]}</Fact>
				{account === null && (
					<>
						<Fact term="Days of history">{days.trim()}</Fact>
						<Fact term="Name">{alias.trim() || "The hub picks one"}</Fact>
					</>
				)}
				{googleApp !== null && <Fact term="Google app">{GOOGLE_APPS[googleApp]}</Fact>}
			</dl>
			<h4>What you agree to, version {GMAIL_DISCLOSURE_VERSION}</h4>
			<ul>
				{[...DISCLOSURE_COPY, ...DISCLOSURE[mode], ...DISCLOSURE_END].map((sentence) => (
					<li key={sentence}>{sentence}</li>
				))}
			</ul>
			<p>
				Next, the desktop app asks for your client file and opens Google in your browser. Then you
				review the connection and approve it with your PIN. Until then{" "}
				{account === null ? "nothing is connected" : "the mailbox stays as it is"}, and you can
				cancel at any time.
			</p>
		</>
	);
}

function StepForm({
	snapshot,
	draft,
	taken,
	onChange,
	onClose,
}: Omit<SignInWizardProps, "opened">): ReactElement {
	const [checked, setChecked] = useState(false);
	const { sending } = snapshot.signIn;
	const problems = problemsOf(draft, taken);
	const last = draft.step === "disclosure";
	const waiting = last && (snapshot.status !== "ready" || sending !== null);

	function submit(event: FormEvent<HTMLFormElement>): void {
		event.preventDefault();
		if (waiting) return;
		const wrong = Object.keys(problems)[0];
		if (wrong !== undefined) {
			setChecked(true);
			event.currentTarget.querySelector<HTMLElement>(`[name="${wrong}"]`)?.focus();
			return;
		}
		if (!last) {
			onChange(move(draft, 1));
			return;
		}
		const start = startOf(draft);
		if (start === null) {
			onChange({ ...draft, step: "mailbox" });
			return;
		}
		onChange({ ...draft, sent: true });
		snapshot.startSignIn(start);
	}

	return (
		<form noValidate onSubmit={submit}>
			<StepFields
				draft={draft}
				problems={checked ? problems : {}}
				onChange={(changed) => onChange({ ...changed, sent: false })}
			/>
			<div className="gmail-connection__actions">
				<button
					type="submit"
					aria-disabled={waiting}
					onMouseDown={ignoreSecondPress}
					onClick={ignoreSecondPress}
				>
					{last ? "Agree and continue to Google" : "Continue"}
				</button>
				{stepsOf(draft)[0] !== draft.step && (
					<button
						type="button"
						aria-disabled={sending !== null}
						onClick={() => {
							if (sending === null) onChange(move(draft, -1));
						}}
					>
						Back
					</button>
				)}
				<button
					type="button"
					aria-disabled={sending !== null}
					onClick={() => {
						if (sending === null) onClose();
					}}
				>
					Discard these choices
				</button>
			</div>
			<p role="status">{sending === "start" ? "Asking the hub to start the sign-in." : ""}</p>
		</form>
	);
}

/** Every choice before Google. Only its last step, the disclosure, asks the hub for anything. */
export function SignInWizard({ opened, ...props }: SignInWizardProps): ReactElement {
	const headingId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		if (!opened.current) return;
		opened.current = false;
		focusInView(heading.current);
	}, [opened]);
	const { draft, snapshot } = props;
	const { refusal } = snapshot.signIn;
	const steps = stepsOf(draft);
	return (
		<section aria-labelledby={headingId} className="gmail-connection__panel">
			<h3 id={headingId} ref={heading} tabIndex={-1} data-step-heading="">
				{TITLES[draft.step]}
			</h3>
			<p>
				{draft.account === null ? (
					"Adding a Gmail mailbox"
				) : (
					<>
						Signing in again to <bdi>{draft.account.alias}</bdi>
					</>
				)}
				, step {steps.indexOf(draft.step) + 1} of {steps.length}.
			</p>
			{refusal?.action === "start" && draft.sent && (
				<p role="alert">{REFUSALS.start[refusal.code]}</p>
			)}
			<StepForm key={draft.step} {...props} />
		</section>
	);
}

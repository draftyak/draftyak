import {
	type FocusEvent,
	type ReactElement,
	type ReactNode,
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { DesktopReviewResult } from "../../../apps/web/src/index.ts";
import type { SiwcNotice, SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import type { PlanHost } from "./host.ts";
import { planChoice } from "./plan-choice.ts";
import { type Plan, usePlan } from "./plan-state.ts";

/** The app opens this page by the id; only a browser gets the address. */
const USAGE_PAGE = { id: "manage-usage", url: "https://chatgpt.com/settings/usage" } as const;
const REMOVE_IN_CHATGPT =
	"Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.";

const REFUSALS: Readonly<Record<Exclude<DesktopReviewResult, "opened">, string>> = {
	FORBIDDEN: "The hub doesn't let this device do this.",
	STALE: "This changed after it was shown, so the approval window didn't open. Check it again.",
	UNAVAILABLE: "The approval window may not be open. If you don't see it, try again.",
};

export interface PlanPartProps {
	readonly host: PlanHost;
	readonly instanceId: string;
}

interface Controls {
	readonly host: PlanHost;
	readonly instanceId: string;
	readonly state: SiwcState;
	readonly ask: Plan["ask"];
	readonly opening: boolean;
	/** Why the controls do nothing here; null where they work. */
	readonly inert: string | null;
	readonly inertId: string;
}

interface StepProps {
	readonly controls: Controls;
}

const inUse = ({ signIn, planUsage }: SiwcState): boolean =>
	signIn === "signed-in" && planUsage === "on";

const planOff = ({ signIn, planUsage }: SiwcState): boolean =>
	signIn === "declined" || (signIn === "signed-in" && planUsage === "off");

/** There is something at OpenAI or here that a disconnect takes away. */
const connected = ({ signIn }: SiwcState): boolean => signIn !== "none" && signIn !== "signed-out";

function signInText({ signIn, planUsage }: SiwcState): string {
	switch (signIn) {
		case "none":
			return "Not signed in with ChatGPT.";
		case "declined":
			return "The sign-in with ChatGPT was declined, so DraftYak can't use your plan.";
		case "signed-out":
			return "DraftYak is signed out of ChatGPT.";
		case "reauth-required":
			return "The sign-in with ChatGPT ended. Sign in again to use your plan.";
		case "signed-in":
			return `Signed in with ChatGPT. ChatGPT plan usage is ${planUsage}.`;
	}
}

/** Signed out without the notice is how the hub tells a confirmed revocation. */
function disconnectText({ signIn, notice }: SiwcState): string {
	if (signIn !== "signed-out") return "";
	if (notice === null) return "Disconnected. OpenAI confirmed the revocation.";
	return notice.kind === "revoke-unconfirmed"
		? "Disconnected on this computer, but OpenAI didn't confirm the revocation."
		: "";
}

/** Keeps the keyboard in the part when the control that had the focus goes away. */
function useFocusFallback(target: RefObject<HTMLElement | null>): {
	readonly onFocus: (event: FocusEvent) => void;
	readonly onBlur: (event: FocusEvent) => void;
} {
	const focused = useRef<Element | null>(null);
	useLayoutEffect(() => {
		if (focused.current === null || focused.current.isConnected) return;
		focused.current = null;
		target.current?.focus();
	});
	return {
		onFocus(event) {
			focused.current = event.target;
		},
		onBlur(event) {
			// Only the window lost focus, as it does to the approval window: the control keeps it.
			if (event.target.ownerDocument.activeElement === event.target) return;
			focused.current = null;
		},
	};
}

function RequestStatus({
	press,
	request,
	state,
}: Pick<Plan, "press" | "request"> & { readonly state: SiwcState | null }): ReactElement {
	let text = "";
	if (press?.status === "opening") text = "Opening the approval window";
	else if (request?.status === "opened")
		// Nobody tells the page that the owner confirmed or cancelled, so this holds after both.
		text = "Confirm or cancel in the approval window. The result shows here.";
	else if (request?.kind === "ai.credential-disconnect" && state !== null)
		text = disconnectText(state);
	return (
		<>
			<p role="status">{text}</p>
			{press !== null && press.status !== "opening" && <p role="alert">{REFUSALS[press.status]}</p>}
		</>
	);
}

/** What the hub says about the instance's sign-in, then the part's own content. */
function PlanFrame({
	host,
	instanceId,
	label,
	summary = signInText,
	children,
}: PlanPartProps & {
	readonly label: string;
	readonly summary?: (state: SiwcState) => string;
	readonly children: (controls: Controls) => ReactNode;
}): ReactElement {
	const { read, opening, press, request, retry, ask } = usePlan(host, instanceId);
	const line = useRef<HTMLParagraphElement>(null);
	const { onFocus, onBlur } = useFocusFallback(line);
	const inertId = useId();
	const state = read.status === "ready" ? read.state : null;
	let inert: string | null = null;
	if (host.approvals === null) inert = "You can do this only in the DraftYak desktop app.";
	else if (state?.path === null) inert = "This device may not change the hub's settings.";
	return (
		<section aria-label={label} onFocus={onFocus} onBlur={onBlur}>
			<p ref={line} role="status" tabIndex={-1}>
				{state !== null
					? summary(state)
					: read.status === "failed"
						? "DraftYak couldn't check the sign-in with ChatGPT."
						: "Checking the sign-in with ChatGPT"}
			</p>
			{read.status === "failed" && (
				<button type="button" onClick={retry}>
					Check again
				</button>
			)}
			{state !== null &&
				children({
					host,
					instanceId,
					state,
					ask,
					opening,
					inert,
					inertId,
				})}
			<RequestStatus press={press} request={request} state={state} />
		</section>
	);
}

function Control({
	controls: { opening, inert, inertId },
	act,
	children,
}: StepProps & { readonly act: () => void; readonly children: string }): ReactElement {
	const off = opening || inert !== null;
	return (
		<button
			type="button"
			aria-disabled={off}
			aria-describedby={inert === null ? undefined : inertId}
			onClick={(event) => {
				// WebKit doesn't focus a clicked button, so the focus couldn't come back to it.
				event.currentTarget.focus();
				if (!off) act();
			}}
		>
			{children}
		</button>
	);
}

function InertReason({ controls: { inert, inertId } }: StepProps): ReactElement | null {
	return inert === null ? null : <p id={inertId}>{inert}</p>;
}

/** The connect operation's button, or where the owner signs in when it can't start here. */
function Connect({ controls, children }: StepProps & { readonly children: string }): ReactElement {
	const { ask, instanceId, state } = controls;
	if (state.path === "hub-app") return <p>Sign in from the DraftYak app on the hub's computer.</p>;
	if (state.path === "cli")
		return (
			<>
				<p>
					Sign in with this command on the hub's computer:{" "}
					<code>draftyak siwc-sign-in {instanceId}</code>
				</p>
				<p>
					If that computer has no browser, first open an SSH session from one that has, and run the
					command in it:{" "}
					<code>
						ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:1455:127.0.0.1:1455 {"<user>@<hub>"}
					</code>
				</p>
			</>
		);
	return (
		<Control controls={controls} act={() => ask("ai.credential-connect")}>
			{children}
		</Control>
	);
}

/** Another way to pay, which only the owner takes: DraftYak never switches to it. */
function ApiKeyOffer({ controls }: StepProps): ReactElement {
	const [elsewhere, setElsewhere] = useState(false);
	const { host } = controls;
	return (
		<>
			<p>OpenAI bills an API key separately, on top of your ChatGPT plan.</p>
			<Control
				controls={controls}
				act={() =>
					setElsewhere(!host.openAddProvider({ plugin: "ai-responses-api", mode: "api-key" }))
				}
			>
				Use an OpenAI API key instead
			</Control>
			<p role="status">
				{elsewhere
					? 'On the AI routing screen, choose "Add a provider: Responses API", then ask for the draft with it.'
					: ""}
			</p>
		</>
	);
}

/** What is missing before the plan can draft: the sign-in, or its use of the plan. */
function NextStep({ controls }: StepProps): ReactElement | null {
	if (inUse(controls.state)) return null;
	if (!planOff(controls.state)) return <Connect controls={controls}>Continue with ChatGPT</Connect>;
	return (
		<>
			<p>While ChatGPT plan usage is off, this provider writes no drafts.</p>
			<Connect controls={controls}>Turn on ChatGPT plan usage</Connect>
			<ApiKeyOffer controls={controls} />
		</>
	);
}

function Notice({ notice }: { readonly notice: SiwcNotice | null }): ReactElement | null {
	switch (notice?.kind) {
		case "revoke-unconfirmed":
			return <p>OpenAI didn't confirm that DraftYak's access ended. {REMOVE_IN_CHATGPT}</p>;
		case "restored":
			return <p>A backup holds no ChatGPT sign-in, so sign in again after the restore.</p>;
		case "transfer-expired":
			return (
				<p>
					The sign-in expired.
					{notice.signInMayHaveFinished && ` It may have finished in ChatGPT. ${REMOVE_IN_CHATGPT}`}
				</p>
			);
		case undefined:
			return null;
	}
}

function ManageUsage({ host: { openLink } }: Pick<PlanPartProps, "host">): ReactElement {
	const [failed, setFailed] = useState(false);
	if (openLink === null)
		return (
			<a href={USAGE_PAGE.url} target="_blank" rel="noreferrer">
				Manage usage
			</a>
		);
	const open = async (): Promise<void> => {
		setFailed(false);
		try {
			await openLink(USAGE_PAGE.id);
		} catch {
			setFailed(true);
		}
	};
	return (
		<>
			<button type="button" onClick={() => void open()}>
				Manage usage
			</button>
			{failed && <p role="alert">The page may not have opened. Try again.</p>}
		</>
	);
}

/** What the owner agrees to with the sign-in, there before it and as long as it lasts. */
function PlanTerms({ state }: { readonly state: SiwcState }): ReactElement {
	return (
		<dl>
			<dt>Who pays</dt>
			<dd>
				Your ChatGPT plan. Every draft counts toward its limits. Drafts use credits only if your
				ChatGPT settings let other apps do that.
			</dd>
			<dt>What is shared</dt>
			<dd>
				When you ask for a draft, OpenAI gets that conversation with your instruction, style notes
				and signature, and only if you allowed it for the account. DraftYak gets your ChatGPT
				account's name and email address, not your chats or files.
			</dd>
			<dt>How to stop</dt>
			<dd>
				{connected(state) ? "Choose" : "Once you are signed in, choose"} Disconnect and confirm with
				your PIN. DraftYak then deletes its sign-in and asks OpenAI to end its access. That doesn't
				take back what was already sent.
			</dd>
		</dl>
	);
}

/** The AI routing screen's part: the sign-in, the plan's use and the disconnect. */
export function PlanProvider({ host, instanceId }: PlanPartProps): ReactElement {
	return (
		<PlanFrame host={host} instanceId={instanceId} label="ChatGPT plan">
			{(controls) => {
				const { ask, state } = controls;
				return (
					<>
						{state.account !== null && (
							<p>
								ChatGPT account: <bdi>{state.account}</bdi>
							</p>
						)}
						<Notice notice={state.notice} />
						<PlanTerms state={state} />
						<NextStep controls={controls} />
						{connected(state) && (
							<Control controls={controls} act={() => ask("ai.credential-disconnect")}>
								Disconnect
							</Control>
						)}
						<InertReason controls={controls} />
					</>
				);
			}}
		</PlanFrame>
	);
}

/** The AI drafting screen's billing line. */
export function PlanBilling({ host, instanceId }: PlanPartProps): ReactElement {
	return (
		<PlanFrame
			host={host}
			instanceId={instanceId}
			label="ChatGPT plan"
			summary={(state) => (inUse(state) ? "Using ChatGPT plan" : signInText(state))}
		>
			{(controls) =>
				inUse(controls.state) ? (
					<ManageUsage host={host} />
				) : (
					<>
						<NextStep controls={controls} />
						<InertReason controls={controls} />
					</>
				)
			}
		</PlanFrame>
	);
}

/** What a failed draft on the plan leaves to the owner. */
export function PlanFailure({
	host,
	instanceId,
	reason,
}: PlanPartProps & { readonly reason: string }): ReactElement | null {
	const choice = planChoice(reason);
	switch (choice) {
		case "wait":
			return <p>Wait a few minutes before you ask again.</p>;
		case "manage-usage":
			return (
				<>
					<p>
						Wait until your ChatGPT plan's limit resets, or see in ChatGPT what is left. ChatGPT's
						usage settings can let other apps use your credits after the limit.
					</p>
					<ManageUsage host={host} />
				</>
			);
		case "sign-in":
			return (
				<PlanFrame host={host} instanceId={instanceId} label="After the failed draft">
					{(controls) => (
						<>
							{inUse(controls.state) && <p>If the next draft fails the same way, sign in again.</p>}
							<Connect controls={controls}>Continue with ChatGPT</Connect>
							<InertReason controls={controls} />
						</>
					)}
				</PlanFrame>
			);
		case "use-api-key":
			return (
				<PlanFrame host={host} instanceId={instanceId} label="After the failed draft">
					{(controls) => (
						<>
							{planOff(controls.state) ? (
								<NextStep controls={controls} />
							) : (
								<ApiKeyOffer controls={controls} />
							)}
							<InertReason controls={controls} />
						</>
					)}
				</PlanFrame>
			);
		case null:
			return null;
	}
}

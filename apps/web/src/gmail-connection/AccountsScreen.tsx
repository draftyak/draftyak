import type { Account } from "@draftyak/protocol/entities/account";
import { type ReactElement, useRef, useState } from "react";
import { Fact, ignoreSecondPress, ReviewAction } from "../desktop/DesktopParts.tsx";
import type { DesktopSnapshot } from "../desktop/desktop-controller.ts";
import { displayTime } from "../inbox/presentation.ts";
import {
	type AccountPage,
	type GmailFlowStatus,
	isRunning,
	type MailboxRecord,
	mailState,
} from "./gmail-records.ts";
import {
	ACCOUNT_STATES,
	type GoogleAppState,
	MAIL_STATES,
	MODE_MEANINGS,
	MODES,
	REFUSALS,
} from "./gmail-texts.ts";
import { SignInProgress } from "./SignInProgress.tsx";
import { SignInWizard } from "./SignInWizard.tsx";
import {
	GMAIL_DISCLOSURE_VERSION,
	NEW_MAILBOX,
	type SignInDraft,
	sameChoices,
	signInAgain,
} from "./sign-in-draft.ts";
import { holdsUp } from "./sign-in-state.ts";
import "./gmail-connection.css";

export interface SignInForm {
	readonly draft: SignInDraft | null;
	readonly setDraft: (draft: SignInDraft | null) => void;
	/** The owner's word on the Google app of the sign-in this window started. */
	readonly googleApp: GoogleAppState | null;
	/** The outcome that the owner closed. */
	readonly closed: string | null;
	readonly close: (flow: GmailFlowStatus) => void;
}

/** What the hub still learns about an ended sign-in makes it another outcome. */
const outcomeOf = ({ id, reason, cleanup }: GmailFlowStatus): string =>
	[id, reason, cleanup].join(" ");

/** What was entered lives here, above the screens, so no failed read or other screen drops it. */
export function useSignInForm(started: string | null): SignInForm {
	const [form, setForm] = useState<{
		readonly draft: SignInDraft | null;
		readonly googleApp: GoogleAppState | null;
		readonly closed: string | null;
		readonly started: string | null;
	}>({ draft: null, googleApp: null, closed: null, started });
	// Once the hub started the sign-in, it holds the choices that were sent.
	if (form.started !== started) {
		const sent = started !== null && form.draft?.sent ? form.draft : null;
		setForm({
			...form,
			started,
			draft: sent === null ? form.draft : null,
			googleApp: sent?.googleApp ?? null,
		});
	}
	return {
		...form,
		setDraft: (draft) => setForm((current) => ({ ...current, draft })),
		close: (flow) => setForm((current) => ({ ...current, closed: outcomeOf(flow) })),
	};
}

export interface AccountsScreenProps {
	readonly snapshot: DesktopSnapshot;
	readonly page: AccountPage;
	readonly flow: GmailFlowStatus | null;
	readonly mailboxes: readonly MailboxRecord[] | null;
	readonly form: SignInForm;
}

function SignInAgain({
	account,
	busy,
	onStart,
}: {
	readonly account: Account;
	readonly busy: boolean;
	readonly onStart: (draft: SignInDraft) => void;
}): ReactElement | null {
	if (account.channel !== "email" || account.status === "disconnecting") return null;
	if (account.disclosureVersion > GMAIL_DISCLOSURE_VERSION)
		return <p>You agreed to a newer text for it than this app knows. Update the app first.</p>;
	return (
		<div className="gmail-connection__actions">
			<button
				type="button"
				aria-disabled={busy}
				onClick={() => {
					if (!busy) onStart(signInAgain(account));
				}}
			>
				Sign in again to <bdi>{account.alias}</bdi>
			</button>
		</div>
	);
}

/** An active mailbox need not be up to date, so its row says how its mail stands. */
function standing(account: Account, mailbox: MailboxRecord | undefined): string {
	return account.channel === "email" && account.status === "active"
		? MAIL_STATES[mailState(mailbox, Date.now())]
		: ACCOUNT_STATES[account.status];
}

function AccountRow({
	account,
	mailbox,
	snapshot,
	children,
}: {
	readonly account: Account;
	/** Undefined when the hub did not say how current its mail is. */
	readonly mailbox: MailboxRecord | undefined;
	readonly snapshot: DesktopSnapshot;
	readonly children: ReactElement | null;
}): ReactElement {
	const added = displayTime(account.createdAt);
	const deadline = account.deletionDeadline === null ? null : displayTime(account.deletionDeadline);
	const synced = displayTime(mailbox?.syncedAt ?? null);
	return (
		<li>
			<h3>
				<bdi>{account.alias}</bdi>
			</h3>
			<p>{standing(account, mailbox)}</p>
			<dl>
				{account.channel === "email" ? (
					<Fact term="Mailbox">
						<bdi>{account.address}</bdi>
					</Fact>
				) : (
					<Fact term="Chat workspace">
						{account.teamId ? <code>{account.teamId}</code> : "Not known"}
					</Fact>
				)}
				{mailbox !== undefined && (
					<Fact term="Last up to date">
						{synced.dateTime === null ? (
							"Not yet"
						) : (
							<time dateTime={synced.dateTime}>{synced.text}</time>
						)}
					</Fact>
				)}
				<Fact term="Access">
					{MODES[account.mode]}.{account.channel === "email" && ` ${MODE_MEANINGS[account.mode]}`}
				</Fact>
				<Fact term="Added">
					<time dateTime={added.dateTime ?? undefined}>{added.text}</time>
				</Fact>
				{deadline !== null && (
					<Fact term="Its data is deleted on">
						<time dateTime={deadline.dateTime ?? undefined}>{deadline.text}</time>
						{account.channel === "email" && ", unless you sign in again before that"}
					</Fact>
				)}
			</dl>
			{children}
			<ReviewAction snapshot={snapshot} rowId={account.id}>
				Disconnect <bdi>{account.alias}</bdi>
			</ReviewAction>
		</li>
	);
}

/**
 * An outcome stays until it is closed. A good one or a cancellation that this window never followed
 * is news only while something is left to do about the permission at Google.
 */
function isNews(flow: GmailFlowStatus, followed: boolean, closed: string | null): boolean {
	if (outcomeOf(flow) === closed) return false;
	if (followed || (flow.phase === "failed" && flow.reason !== "cancelled")) return true;
	return flow.cleanup === "pending" || flow.cleanup === "unconfirmed";
}

export function AccountsScreen({
	snapshot,
	page,
	flow,
	mailboxes,
	form,
}: AccountsScreenProps): ReactElement {
	const { access, signIn } = snapshot;
	const { closed, draft, setDraft } = form;
	const opened = useRef(false);
	const mayChange = access?.capabilities.includes("admin") === true;
	const running = flow !== null && isRunning(flow);
	const held = holdsUp(flow, signIn);
	const accounts = page.accounts.map(({ account }) => account);
	const wizard = mayChange && !running && draft !== null;
	const followed = flow !== null && flow.id === signIn.seen;
	const progress = flow !== null && !wizard && (running || isNews(flow, followed, closed));
	const googleApp = flow !== null && flow.id === signIn.started ? form.googleApp : null;
	return (
		<>
			{wizard && (
				<SignInWizard
					snapshot={snapshot}
					draft={draft}
					taken={accounts.map(({ alias }) => alias)}
					opened={opened}
					onChange={setDraft}
					onClose={() => setDraft(null)}
				/>
			)}
			{progress && (
				<SignInProgress
					key={flow.id}
					snapshot={snapshot}
					flow={flow}
					past={flow.phase === "connected" && !followed}
					googleApp={googleApp}
					onRetry={() => {
						form.close(flow);
						setDraft(sameChoices(flow, googleApp));
					}}
					onClose={() => form.close(flow)}
				/>
			)}
			{running && draft !== null && (
				<p>What you entered here is kept. It comes back when this sign-in has ended.</p>
			)}
			{/* A cancellation can be refused because the sign-in is gone, and with it its panel. */}
			{!progress && signIn.refusal?.action === "cancel" && (
				<p role="alert">{REFUSALS.cancel[signIn.refusal.code]}</p>
			)}
			{mayChange && !held && !wizard && (
				<div className="gmail-connection__actions">
					<button
						type="button"
						onMouseDown={ignoreSecondPress}
						onClick={({ detail }) => {
							if (detail < 2) setDraft(NEW_MAILBOX);
						}}
					>
						Add a Gmail mailbox
					</button>
				</div>
			)}
			{!mayChange && (
				<p>To add a mailbox or sign in again, use a device that may change hub settings.</p>
			)}
			{accounts.length === 0 ? (
				<p>No accounts on this page.</p>
			) : (
				<ul className="desktop-screens__rows">
					{page.accounts.map(({ account, generation }) => (
						<AccountRow
							key={account.id}
							account={account}
							mailbox={mailboxes?.find(
								(each) => each.accountId === account.id && each.generation === generation,
							)}
							snapshot={snapshot}
						>
							{mayChange ? (
								<SignInAgain
									account={account}
									busy={held || wizard}
									onStart={(again) => {
										opened.current = true;
										setDraft(again);
									}}
								/>
							) : null}
						</AccountRow>
					))}
				</ul>
			)}
		</>
	);
}

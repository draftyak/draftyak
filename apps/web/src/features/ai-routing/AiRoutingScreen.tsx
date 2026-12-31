import type { Account } from "@draftyak/protocol/entities/account";
import type { RoutingDestination } from "@draftyak/protocol/entities/routing";
import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { type ReactElement, type RefObject, useCallback, useId, useRef, useState } from "react";
import { displayTime } from "../../inbox/presentation.ts";
import { ProviderList } from "./ProviderList.tsx";
import type {
	AccountRouting,
	ChoiceRefusal,
	NewProvider,
	ProviderChange,
} from "./provider-port.ts";
import {
	ApprovalStep,
	type Asked,
	NOT_IN_THIS_VERSION,
	Panel,
	type PanelProps,
	place,
	RequestState,
	useOwnerAction,
	Whereabouts,
} from "./routing-parts.tsx";
import "./ai-routing.css";

/** One AI provider instance as the hub describes it. */
export interface RoutingProvider {
	readonly id: string;
	readonly name: string;
	/** Whether the hub fixes its address. Any other provider is a server of the owner's own. */
	readonly hosted: boolean;
	/**
	 * The billing mode: "api-key", "none", one that came with an added plugin, or "other" for a kind
	 * that this page doesn't set up.
	 */
	readonly mode: string;
	readonly endpoint: string;
	/** What the hub found at the address, whatever the provider is called; null for a server's name. */
	readonly destination: RoutingDestination | null;
	readonly model: string | null;
	readonly training: TrainingPosture;
	readonly state: "enabled" | "disabled" | "removing";
	/** Grows with every change of the provider. */
	readonly revision: number;
}

export interface RoutingPermission {
	readonly providerId: string;
	readonly since: number;
	/**
	 * Why the hub doesn't accept the permission now; null while it does. Another address or answer
	 * about training ends it instead, so "provider" is one that isn't in use or whose address leads
	 * somewhere else now. "other" is any other reason, such as an address that nobody could look up.
	 */
	readonly lapsed: "provider" | "account" | "device" | "other" | null;
}

export interface RoutingAccount {
	readonly account: Account;
	/** Null if the hub doesn't tell what the owner allowed, and which provider drafts. */
	readonly routing: Omit<AccountRouting, "accountId"> | null;
}

/**
 * changed: the hub holds something else than the page showed, so nothing was done. unavailable: this
 * version, or this window, can't do it.
 */
export type RoutingAnswer = "done" | "refused" | "changed" | "unavailable";

/**
 * done: the provider was saved, and a new one's key can be entered in the approval window. added: it
 * needs no key. key-missing: it was saved, but the approval window for its key didn't open.
 */
export type ProviderAnswer = RoutingAnswer | "added" | "key-missing" | "invalid" | "limit";

/** A provider that this page showed and that is gone, whoever removed it. */
export interface RemovedProvider {
	readonly id: string;
	readonly name: string;
	/** Codes for what the hub couldn't confirm at the provider. */
	readonly notices: readonly string[];
}

/** What this page can do at all. It offers nothing else. */
export interface RoutingAbilities {
	/** The approval window of the desktop app, for permissions and keys. */
	readonly approvalWindow: boolean;
	/** Whether that window takes a key. */
	readonly enterKey: boolean;
	/** Whether the hub tells what each account allows. */
	readonly permissions: boolean;
	readonly withdraw: boolean;
	readonly choose: boolean;
	readonly add: boolean;
	readonly change: boolean;
	readonly remove: boolean;
}

/**
 * The host owns these calls. Each resolves with the hub's answer and rejects if none came in time.
 * The hub and the approval window look up everything that isn't given here.
 */
export interface AiRoutingIntents {
	/** Done once the approval window was opened; only the owner's PIN there allows the provider. */
	requestPermission(accountId: string, providerId: string): Promise<RoutingAnswer>;
	/** Needs no approval. Done once the props show the result. */
	withdrawPermission(accountId: string, providerId: string): Promise<RoutingAnswer>;
	/** Lets a provider that the account may use draft for it. */
	chooseProvider(accountId: string, providerId: string): Promise<RoutingAnswer>;
	/** Done once the approval window was opened; only that window ever gets the key. */
	enterKey(providerId: string): Promise<RoutingAnswer>;
	addProvider(provider: NewProvider): Promise<ProviderAnswer>;
	changeProvider(providerId: string, change: ProviderChange): Promise<ProviderAnswer>;
	removeProvider(providerId: string): Promise<RoutingAnswer>;
	/** The owner has read what the page says about the removed providers. */
	hideRemoved(): void;
}

export interface AiRoutingScreenProps {
	readonly providers: readonly RoutingProvider[];
	/** Stay on the page, with what the hub couldn't confirm, until the owner hides them. */
	readonly removed: readonly RemovedProvider[];
	readonly accounts: readonly RoutingAccount[];
	readonly can: RoutingAbilities;
	readonly intents: AiRoutingIntents;
}

/**
 * What the owner can allow here, one account at a time. Any other destination stays refused. The hub
 * looks up a server's name when it asks for the permission, and again before each draft.
 */
const ALLOWABLE: readonly (RoutingDestination | null)[] = [
	"cloud-no-train",
	"cloud",
	"local-network",
	null,
];

const SENT: Readonly<Record<Account["channel"], string>> = {
	email:
		"For each draft, the messages of that conversation with their subjects and senders, and your " +
		"instruction, style notes and signature. Attachments aren't sent.",
	chat:
		"For each draft, the messages of that thread with their channel, authors and times, and your " +
		"instruction, style notes and signature. Files aren't sent.",
};

type Lapse = NonNullable<RoutingPermission["lapsed"]>;

const LAPSED: Readonly<Record<Lapse, string>> = {
	provider: "its address leads somewhere else now",
	account: "this account has changed since",
	device: "the device you used can't allow providers any more",
	other: "the hub doesn't accept that now",
};

/** The hub keeps these permissions until they are withdrawn: they can count again without the PIN. */
const RETURNS: Readonly<Partial<Record<Lapse, string>>> = {
	provider:
		"The hub keeps that permission, and it counts again once the address leads back to where it did then.",
	other: "The hub keeps that permission, and it can count again.",
};

/** Why the hub sends this provider nothing, whatever the owner allowed. */
function refusal(provider: RoutingProvider): string | null {
	const { destination, endpoint, hosted, mode, state, training } = provider;
	if (state === "removing") return "it is being removed";
	if (state === "disabled") return "it is turned off";
	if (training !== "no-train") return "it may train on your content";
	if (hosted && (destination === "local" || destination === "local-network"))
		return "this kind of provider works only on the internet";
	if (destination === "local") return null;
	if (!endpoint.startsWith("https:")) return "the connection to its address isn't encrypted";
	return mode === "none" ? "a provider without an API key works only on this computer" : null;
}

/** Why nothing drafts for an account. */
const NO_PROVIDER: Readonly<Record<ChoiceRefusal, string>> = {
	"not-chosen": "No AI provider drafts for this account.",
	account: "No AI provider drafts for this account, because it isn't active.",
	provider:
		"No AI provider drafts for this account, because the one you chose isn't in use any more, or its address leads somewhere else now.",
	"not-allowed":
		"No AI provider drafts for this account, because the one you chose isn't allowed for it now.",
	unavailable: "The hub can't tell which AI provider drafts for this account.",
};

/** Two accounts can have the same alias, so the mailbox or workspace is named too. */
const accountTitle = (account: Account): string =>
	account.channel === "email"
		? `${account.alias} (Gmail, ${account.address})`
		: `${account.alias} (Slack${account.teamId === null ? "" : `, workspace ${account.teamId}`})`;

function Time({ at }: { readonly at: number }): ReactElement {
	const { text, dateTime } = displayTime(at);
	return <time dateTime={dateTime ?? undefined}>{text}</time>;
}

interface RouteProps {
	readonly account: Account;
	readonly provider: RoutingProvider;
	readonly can: RoutingAbilities;
	readonly intents: AiRoutingIntents;
}

function Permission({
	account,
	provider,
	close,
	asked,
	ask,
	news,
}: Omit<RouteProps, "can" | "intents"> &
	Pick<PanelProps, "close"> &
	Asked & {
		/** Set if the facts below aren't the ones that the panel first showed. */
		readonly news: boolean;
		readonly ask: () => void;
	}): ReactElement {
	const name = <bdi>{provider.name}</bdi>;
	return (
		<>
			{news && (
				<p role="alert">
					{name} or this account has changed since you opened this. Check what it says now.
				</p>
			)}
			<dl>
				<dt>What is sent</dt>
				<dd>{SENT[account.channel]}</dd>
				<dt>Who gets it</dt>
				<dd>
					<Whereabouts provider={provider} />
				</dd>
				<dt>Training</dt>
				<dd>
					You told DraftYak that {name} doesn't train on your content. DraftYak can't check that.
				</dd>
			</dl>
			<p>You can stop at any time, but that doesn't take back what was already sent.</p>
			<ApprovalStep asked={asked} ask={ask} close={close}>
				<label>
					<input type="checkbox" required /> I turned off model training at {name}, and its policy
					forbids training on this content.
				</label>
			</ApprovalStep>
		</>
	);
}

/** For a button that can go away by itself: hands a focus on it over to the heir. */
function usePassFocusOn(heir: RefObject<HTMLElement | null>) {
	return useCallback(
		(button: HTMLButtonElement) => () => {
			if (document.activeElement === button) heir.current?.focus();
		},
		[heir],
	);
}

function ProviderRoute({
	account,
	provider,
	permission,
	chosen,
	can,
	intents,
	heading,
}: RouteProps & {
	readonly permission: RoutingPermission | undefined;
	/** Whether this provider drafts for the account. */
	readonly chosen: boolean;
	/** The id of the account's heading, because two accounts can have the same alias. */
	readonly heading: string;
}): ReactElement {
	const [opener, setOpener] = useState<HTMLElement | null>(null);
	const [opened, setOpened] = useState("");
	const [sent, send, setSent] = useOwnerAction<number>(() =>
		intents.withdrawPermission(account.id, provider.id),
	);
	const [asked, ask, setAsked] = useOwnerAction<string>(() =>
		intents.requestPermission(account.id, provider.id),
	);
	const status = useRef<HTMLParagraphElement>(null);
	const passFocusOn = usePassFocusOn(status);
	/** When the owner allowed it, if that still counts. */
	const since = permission?.lapsed === null ? permission.since : undefined;
	/** Set if it doesn't count now but can again, so the owner has to be able to stop it. */
	const returns = permission?.lapsed ? RETURNS[permission.lapsed] : undefined;
	const held = returns === undefined ? since : permission?.since;
	const refused = refusal(provider);
	const active = account.status === "active";
	const allowable =
		since === undefined &&
		refused === null &&
		active &&
		can.approvalWindow &&
		can.withdraw &&
		provider.mode !== "other" &&
		ALLOWABLE.includes(provider.destination);
	const facts = JSON.stringify([provider, account]);
	// An open panel, a request or a withdrawal must not outlive the state it was about.
	if (opener !== null && !allowable) setOpener(null);
	if (asked !== null && (asked.value !== facts || !allowable)) setAsked(null);
	// With the panel closed nobody asked again, so an old success would mislead later.
	if (asked?.status === "done" && opener === null) setAsked(null);
	if (sent !== null && sent.value !== held) setSent(null);
	const close = (): void => {
		setOpener(null);
		if (asked?.status !== "pending") setAsked(null);
	};
	const name = <bdi>{provider.name}</bdi>;
	const kept = returns !== undefined && permission !== undefined && (
		<>
			. You allowed it on <Time at={permission.since} />.
			{provider.state === "enabled" && ` ${returns}`}
		</>
	);
	return (
		<li>
			<p>
				<Whereabouts provider={provider} />
			</p>
			<p role="status" ref={status} tabIndex={-1}>
				{sent?.status === "pending" ? (
					"Withdrawing the permission"
				) : since !== undefined ? (
					<>
						Allowed since <Time at={since} />
						{refused !== null && `, but the hub sends it nothing now, because ${refused}`}
					</>
				) : refused !== null ? (
					<>
						Not allowed, because {refused}
						{kept}
					</>
				) : provider.destination === "local" ? (
					<>Allowed by default, because it runs on this computer{kept}</>
				) : permission?.lapsed ? (
					<>
						No longer allowed. You allowed it on <Time at={permission.since} />, but{" "}
						{LAPSED[permission.lapsed]}.{returns !== undefined && ` ${returns}`}
					</>
				) : provider.mode === "other" ? (
					"Not allowed. You can't allow this kind of provider on this page"
				) : (
					"Not allowed"
				)}
			</p>
			{(allowable || (since !== undefined && can.withdraw)) && (
				<button
					type="button"
					ref={passFocusOn}
					aria-describedby={heading}
					aria-disabled={since !== undefined && sent?.status === "pending"}
					aria-expanded={allowable ? opener !== null : undefined}
					onClick={(event) => {
						if (since !== undefined) void send(since);
						else if (opener === null) {
							setOpened(facts);
							setOpener(event.currentTarget);
						} else close();
					}}
				>
					{allowable ? "Allow" : "Stop allowing"} {name} for {account.alias}
				</button>
			)}
			{since === undefined && held !== undefined && can.withdraw && (
				<button
					type="button"
					ref={passFocusOn}
					aria-describedby={heading}
					aria-disabled={sent?.status === "pending"}
					onClick={() => void send(held)}
				>
					Stop allowing {name} for {account.alias}
				</button>
			)}
			{sent?.status === "refused" && (
				<p role="alert">
					The hub refused to withdraw the permission, so {name} may still get content from{" "}
					{accountTitle(account)}. This device may not have the right to change it.
				</p>
			)}
			{sent?.status === "unanswered" && (
				<p role="alert">
					DraftYak couldn't confirm that the permission was withdrawn, so {name} may still get
					content from {accountTitle(account)}. Try again.
				</p>
			)}
			{sent?.status === "changed" && (
				<p role="alert">The hub doesn't know this permission. Check what this page shows now.</p>
			)}
			{sent?.status === "unavailable" && <p role="alert">{NOT_IN_THIS_VERSION}</p>}
			{can.choose &&
				!chosen &&
				active &&
				refused === null &&
				provider.model !== null &&
				(since !== undefined || provider.destination === "local") && (
					<ChooseProvider
						account={account}
						provider={provider}
						intents={intents}
						heading={heading}
						status={status}
					/>
				)}
			{opener !== null ? (
				<Panel
					title={
						<>
							Allow {name} to get content from {accountTitle(account)}
						</>
					}
					opener={opener}
					heir={status}
					version={facts}
					close={close}
				>
					<Permission
						// Changed facts need a new acknowledgement.
						key={facts}
						account={account}
						provider={provider}
						close={close}
						asked={asked}
						ask={() => void ask(facts)}
						news={opened !== facts}
					/>
				</Panel>
			) : (
				asked !== null && <RequestState asked={asked} />
			)}
		</li>
	);
}

/** Goes away once the provider drafts for the account, and leaves the focus in the row. */
function ChooseProvider({
	account,
	provider,
	intents,
	heading,
	status,
}: Omit<RouteProps, "can"> & {
	readonly heading: string;
	readonly status: RefObject<HTMLElement | null>;
}): ReactElement {
	const [sent, send] = useOwnerAction<null>(() => intents.chooseProvider(account.id, provider.id));
	const passFocusOn = usePassFocusOn(status);
	const failed = sent !== null && sent.status !== "pending" && sent.status !== "done";
	return (
		<>
			<button
				type="button"
				ref={passFocusOn}
				aria-describedby={heading}
				aria-disabled={sent?.status === "pending"}
				onClick={() => void send(null)}
			>
				Draft with <bdi>{provider.name}</bdi> for {account.alias}
			</button>
			{failed && (
				<p role="alert">
					{sent.status === "refused"
						? "The hub refused to draft with this provider. This device may not have the right to change it."
						: sent.status === "unavailable"
							? NOT_IN_THIS_VERSION
							: sent.status === "changed"
								? "Something about this provider or account has changed, so this provider doesn't draft for it. Check what this page shows now, then try again."
								: "DraftYak couldn't confirm that this provider drafts for the account. Check what this page shows, then try again."}
				</p>
			)}
		</>
	);
}

function AccountRoutes({
	entry: { account, routing },
	providers,
	can,
	intents,
	list,
}: Pick<AiRoutingScreenProps, "can" | "providers" | "intents"> & {
	readonly entry: RoutingAccount;
	/** The heading of the providers, above the ways to add one. */
	readonly list: RefObject<HTMLElement | null>;
}): ReactElement {
	const id = useId();
	const passFocusOn = usePassFocusOn(list);
	const counting = routing?.permissions.filter(({ lapsed }) => lapsed === null) ?? [];
	const paused = account.status !== "active" && (
		<p>
			This account isn't active. Until it is, no provider gets its content and you can't allow one.
			What you allowed before doesn't come back by itself: you have to allow it again.
		</p>
	);
	// The hub can already name a provider that was added after the list was read.
	if (providers.length === 0 && counting.length === 0 && !routing?.providerId)
		return (
			<section aria-labelledby={id}>
				<h3 id={id}>{accountTitle(account)}</h3>
				<p>No AI provider is set up yet, so none gets this account's content.</p>
				{can.add && (
					<button type="button" ref={passFocusOn} onClick={() => list.current?.focus()}>
						Set up an AI provider
					</button>
				)}
				{paused}
			</section>
		);
	if (routing === null)
		return (
			<section aria-labelledby={id}>
				<h3 id={id}>{accountTitle(account)}</h3>
				<p>
					{can.permissions
						? "DraftYak can't tell which providers may get this account's content. Try again later."
						: "This version of DraftYak doesn't show which providers may get this account's content."}
				</p>
			</section>
		);
	const { permissions, providerId: chosenId, refusal: missing, automatic } = routing;
	const chosen = providers.find((known) => known.id === chosenId);
	return (
		<section aria-labelledby={id}>
			<h3 id={id}>{accountTitle(account)}</h3>
			<p>
				Its content may go to: this computer
				{counting.length === 0 && " only"}
				{counting.map(({ providerId }) => {
					const provider = providers.find((known) => known.id === providerId);
					return (
						<span key={providerId}>
							,{" "}
							{provider === undefined ? (
								"a provider this page can't show"
							) : (
								<>
									<bdi>{provider.name}</bdi> {place(provider)}
								</>
							)}
						</span>
					);
				})}
			</p>
			<p>
				{missing !== null ? (
					NO_PROVIDER[missing]
				) : (
					<>
						{chosen === undefined ? "A provider this page can't show" : <bdi>{chosen.name}</bdi>}{" "}
						drafts for this account{automatic && ", also without being asked"}.
					</>
				)}
			</p>
			{paused}
			<ul>
				{providers.map((provider) => (
					<ProviderRoute
						key={provider.id}
						account={account}
						provider={provider}
						permission={permissions.find(({ providerId }) => providerId === provider.id)}
						chosen={provider.id === chosenId}
						can={can}
						intents={intents}
						heading={id}
					/>
				))}
			</ul>
		</section>
	);
}

/** Shows where each account's content may go for drafting. Approval happens elsewhere. */
export function AiRoutingScreen({
	providers,
	removed,
	accounts,
	can,
	intents,
}: AiRoutingScreenProps): ReactElement {
	const id = useId();
	const list = useRef<HTMLHeadingElement>(null);
	return (
		<section className="ai-routing" aria-labelledby={id}>
			<h2 id={id}>Where AI drafting may send your content</h2>
			<p>
				By default your content stays on this computer, the one your DraftYak hub runs on. An AI
				provider anywhere else gets an account's content only after you allow that provider for that
				account and confirm with your PIN in the approval window. Once the account changes, or the
				provider's address or your answer about its training, you have to allow it again. If the
				address only leads somewhere else for a while, your permission waits until it leads back.
				Stopping needs no PIN.
			</p>
			<p>
				Each AI provider works through a plugin that comes with DraftYak. Turn that plugin on once
				under Plugins in the desktop app, with your PIN. Until then your hub can't write a draft
				with that provider.
			</p>
			{!can.approvalWindow && (
				<p>
					This page is open without the approval window of the DraftYak desktop app. Use that app to
					allow a provider or to enter an API key.
				</p>
			)}
			{can.approvalWindow && can.permissions && !can.withdraw && (
				<p>
					You can't allow a provider here, because this version of DraftYak has no way to stop it
					again.
				</p>
			)}
			<ProviderList
				providers={providers}
				removed={removed}
				can={can}
				intents={intents}
				heading={list}
			/>
			{accounts.map((entry) => (
				<AccountRoutes
					key={entry.account.id}
					entry={entry}
					providers={providers}
					can={can}
					intents={intents}
					list={list}
				/>
			))}
		</section>
	);
}

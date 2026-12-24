import type { Account } from "@draftyak/protocol/entities/account";
import type { RoutingDestination } from "@draftyak/protocol/entities/routing";
import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import {
	type ReactElement,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { displayTime } from "../../inbox/presentation.ts";
import { aiModes } from "../ai-mode-store.ts";
import { providerSlotOf } from "../ai-modes.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import {
	type AddProviderRequest,
	isSameChoice,
	mountAddProviderFlow,
	openAddProvider,
	type ProviderChoice,
	providerChoices,
} from "./add-provider.ts";
import "./ai-routing.css";

/** One AI provider instance as the hub describes it. */
export interface RoutingProvider {
	readonly id: string;
	readonly name: string;
	readonly mode: string;
	readonly endpoint: string;
	/** What the hub found at the address, whatever the provider is called; null if it couldn't tell. */
	readonly destination: RoutingDestination | null;
	readonly training: TrainingPosture;
}

export interface RoutingPermission {
	readonly providerId: string;
	readonly since: number;
	/**
	 * What changed since, if the hub no longer accepts the permission; null while it does. The hub ties
	 * it to the provider, the account and the approving device exactly as they were. "other" is any
	 * other reason, such as a clock behind the time of the permission.
	 */
	readonly lapsed: "provider" | "account" | "device" | "other" | null;
}

export interface RoutingAccount {
	readonly account: Account;
	readonly allowed: readonly RoutingPermission[];
}

export type RoutingAnswer = "done" | "refused";

/**
 * The host owns these calls. Each resolves with the hub's answer and rejects if none came in time.
 * Ids only: the hub and the approval window look up everything else.
 */
export interface AiRoutingIntents {
	/** Done once the approval window was opened; only the owner's PIN there allows the provider. */
	requestPermission(accountId: string, providerId: string): Promise<RoutingAnswer>;
	/** Needs no approval. Done once the props show the result. */
	withdrawPermission(accountId: string, providerId: string): Promise<RoutingAnswer>;
	/** Done once the approval window was opened; the provider exists only after the owner finishes. */
	requestProvider(request: AddProviderRequest): Promise<RoutingAnswer>;
}

export interface AiRoutingScreenProps {
	readonly providers: readonly RoutingProvider[];
	readonly accounts: readonly RoutingAccount[];
	readonly intents: AiRoutingIntents;
}

const PLACES: Readonly<Partial<Record<RoutingDestination, string>>> = {
	local: "on this computer",
	"local-network": "on your local network",
	"cloud-no-train": "on the internet",
	cloud: "on the internet",
	"cloud-consumer-plan": "on the internet",
};

/** What the owner can allow here, one account at a time. Any other destination stays refused. */
const ALLOWABLE: readonly (RoutingDestination | null)[] = ["cloud-no-train", "cloud"];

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
	provider: "its name, address or settings have changed since",
	account: "this account has changed since",
	device: "the device you used can't allow providers any more",
	other: "the hub doesn't accept that now",
};

/** The hub keeps every permission until it is withdrawn; these can count again without the PIN. */
const RETURNS: Readonly<Partial<Record<Lapse, string>>> = {
	provider:
		"The hub keeps that permission, and it counts again if the provider goes back to what it was.",
	other: "The hub keeps that permission, and it can count again.",
};

/** Why the hub sends this provider nothing, whatever the owner allowed. */
function refusal({ destination, endpoint, mode, training }: RoutingProvider): string | null {
	if (training !== "no-train") return "it may train on your content";
	if (destination === null) return "the hub couldn't check its address";
	if (destination === "local")
		return mode === "none" ? null : "a provider with an API key works only on the internet";
	if (mode === "none") return "a provider without an API key works only on this computer";
	if (destination === "local-network") return "the hub can't use your local network yet";
	return endpoint.startsWith("https:") ? null : "the connection to its address isn't encrypted";
}

/** Two accounts can have the same alias, so the mailbox or workspace is named too. */
const accountTitle = (account: Account): string =>
	account.channel === "email"
		? `${account.alias} (Gmail, ${account.address})`
		: `${account.alias} (Slack${account.teamId === null ? "" : `, workspace ${account.teamId}`})`;

function Time({ at }: { readonly at: number }): ReactElement {
	const { text, dateTime } = displayTime(at);
	return <time dateTime={dateTime ?? undefined}>{text}</time>;
}

const place = ({ destination }: RoutingProvider): string =>
	(destination !== null && PLACES[destination]) || "somewhere the hub couldn't check";

/** The provider's name, then what the hub found at its address. */
function Whereabouts({ provider }: { readonly provider: RoutingProvider }): ReactElement {
	return (
		<>
			<bdi>{provider.name}</bdi>, {place(provider)}, at <code>{provider.endpoint}</code>
		</>
	);
}

interface RouteProps {
	readonly account: Account;
	readonly provider: RoutingProvider;
	readonly intents: AiRoutingIntents;
}

interface PanelProps {
	readonly opener: HTMLElement | null;
	readonly close: () => void;
}

interface Sent<Value> {
	readonly value: Value;
	readonly status: "pending" | RoutingAnswer | "unanswered";
}

/** Delivers one owner action at a time and keeps the raw error off the screen. */
function useOwnerAction<Value>(deliver: (value: Value) => Promise<RoutingAnswer>) {
	const [sent, setSent] = useState<Sent<Value> | null>(null);
	const pending = useRef(false);
	useLayoutEffect(() => {
		pending.current = sent?.status === "pending";
	});
	const send = async (value: Value): Promise<void> => {
		if (pending.current) return;
		pending.current = true;
		const action: Sent<Value> = { value, status: "pending" };
		setSent(action);
		let status: Sent<Value>["status"];
		try {
			status = await deliver(value);
		} catch {
			status = "unanswered";
		}
		// The props can show the result first; the answer no longer counts then.
		setSent((now) => (now === action ? { value, status } : now));
	};
	return [sent, send, setSent] as const;
}

/** Takes the focus while it is open and gives it back to the opener, or to the heir without one. */
function Panel({
	title,
	opener,
	heir,
	close,
	children,
}: PanelProps & {
	readonly title: ReactNode;
	readonly heir?: RefObject<HTMLElement | null>;
	readonly children: ReactNode;
}): ReactElement {
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		heading.current?.focus();
		return () => {
			if (document.activeElement !== document.body) return;
			(opener?.isConnected ? opener : heir?.current)?.focus();
		};
	}, [opener, heir]);
	return (
		<dialog
			open
			aria-labelledby={id}
			onKeyDown={(event) => {
				if (event.key === "Escape") close();
			}}
		>
			<h4 id={id} ref={heading} tabIndex={-1}>
				{title}
			</h4>
			{children}
		</dialog>
	);
}

interface Asked {
	/** The last request for the approval window. It outlives the panel, so its answer isn't lost. */
	readonly asked: Sent<unknown> | null;
}

function RequestState({ asked }: Asked): ReactElement {
	return (
		<>
			<p role="status">
				{asked?.status === "pending"
					? "Opening the approval window"
					: asked?.status === "done"
						? "The approval window was opened. Nothing changes until you confirm there."
						: ""}
			</p>
			{asked?.status === "refused" && (
				<p role="alert">
					The hub refused to open the approval window. This device may not have the right to ask for
					it.
				</p>
			)}
			{asked?.status === "unanswered" && (
				<p role="alert">
					DraftYak couldn't confirm that the approval window was opened. If you don't see it, try
					again.
				</p>
			)}
		</>
	);
}

/** The only way on from this screen, always behind the reliability notice. */
function ApprovalStep({
	asked,
	ask,
	close,
	children,
}: Asked &
	Pick<PanelProps, "close"> & {
		readonly ask: () => void;
		readonly children?: ReactNode;
	}): ReactElement {
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				ask();
			}}
		>
			{children}
			<ReliabilityNotice />
			<p>
				This page can't approve anything. You confirm with your PIN in the approval window, and
				nothing changes before that.
			</p>
			<button type="submit" aria-disabled={asked?.status === "pending"}>
				Continue in the approval window
			</button>
			<button type="button" onClick={close}>
				{asked === null ? "Cancel" : "Close"}
			</button>
			<RequestState asked={asked} />
		</form>
	);
}

function Permission({
	account,
	provider,
	opener,
	heir,
	close,
	asked,
	ask,
}: Omit<RouteProps, "intents"> &
	PanelProps &
	Asked & {
		readonly heir: RefObject<HTMLElement | null>;
		readonly ask: () => void;
	}): ReactElement {
	const name = <bdi>{provider.name}</bdi>;
	return (
		<Panel
			title={
				<>
					Allow {name} to get content from {accountTitle(account)}
				</>
			}
			opener={opener}
			heir={heir}
			close={close}
		>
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
		</Panel>
	);
}

function ProviderRoute({
	account,
	provider,
	permission,
	intents,
	heading,
}: RouteProps & {
	readonly permission: RoutingPermission | undefined;
	/** The id of the account's heading, because two accounts can have the same alias. */
	readonly heading: string;
}): ReactElement {
	const [opener, setOpener] = useState<HTMLElement | null>(null);
	const [sent, send, setSent] = useOwnerAction<number>(() =>
		intents.withdrawPermission(account.id, provider.id),
	);
	const [asked, ask, setAsked] = useOwnerAction<string>(() =>
		intents.requestPermission(account.id, provider.id),
	);
	const status = useRef<HTMLParagraphElement>(null);
	const passFocusOn = useCallback(
		(button: HTMLButtonElement) => () => {
			if (document.activeElement === button) status.current?.focus();
		},
		[],
	);
	/** When the owner allowed it, if that still counts. */
	const since = permission?.lapsed === null ? permission.since : undefined;
	/** Set if it doesn't count now but can again, so the owner has to be able to stop it. */
	const returns = permission?.lapsed ? RETURNS[permission.lapsed] : undefined;
	const held = returns === undefined ? since : permission?.since;
	const refused = refusal(provider);
	const allowable =
		since === undefined &&
		refused === null &&
		account.status === "active" &&
		ALLOWABLE.includes(provider.destination);
	const facts = JSON.stringify(provider);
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
			. You allowed it on <Time at={permission.since} />. {returns}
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
				) : (
					"Not allowed"
				)}
			</p>
			{(allowable || since !== undefined) && (
				<button
					type="button"
					ref={passFocusOn}
					aria-describedby={heading}
					aria-disabled={since !== undefined && sent?.status === "pending"}
					aria-expanded={allowable ? opener !== null : undefined}
					onClick={(event) => {
						if (since !== undefined) void send(since);
						else if (opener === null) setOpener(event.currentTarget);
						else close();
					}}
				>
					{allowable ? "Allow" : "Stop allowing"} {name} for {account.alias}
				</button>
			)}
			{since === undefined && held !== undefined && (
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
			{opener !== null ? (
				<Permission
					// Changed facts need a new acknowledgement.
					key={facts}
					account={account}
					provider={provider}
					opener={opener}
					heir={status}
					close={close}
					asked={asked}
					ask={() => void ask(facts)}
				/>
			) : (
				asked !== null && <RequestState asked={asked} />
			)}
		</li>
	);
}

function AccountRoutes({
	entry: { account, allowed },
	providers,
	intents,
}: Pick<AiRoutingScreenProps, "providers" | "intents"> & {
	readonly entry: RoutingAccount;
}): ReactElement {
	const id = useId();
	const counting = allowed.filter(({ lapsed }) => lapsed === null);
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
			{account.status !== "active" && (
				<p>
					This account isn't active. Until it is, no provider gets its content and you can't allow
					one. What you allowed before doesn't come back by itself: you have to allow it again.
				</p>
			)}
			<ul>
				{providers.map((provider) => (
					<ProviderRoute
						key={provider.id}
						account={account}
						provider={provider}
						permission={allowed.find(({ providerId }) => providerId === provider.id)}
						intents={intents}
						heading={id}
					/>
				))}
			</ul>
		</section>
	);
}

interface Adding {
	readonly choice: ProviderChoice;
	readonly opener: HTMLElement | null;
}

function AddProvider({
	choice,
	adding,
	close,
	intents,
}: Pick<AiRoutingScreenProps, "intents"> & {
	readonly choice: ProviderChoice;
	/** Set while this choice's panel is open. */
	readonly adding: Adding | null;
	readonly close: () => void;
}): ReactElement {
	const { label, mode, plugin } = choice;
	const [asked, ask, setAsked] = useOwnerAction<null>(() =>
		intents.requestProvider({ plugin, mode }),
	);
	if (asked?.status === "done" && adding === null) setAsked(null);
	const leave = (): void => {
		close();
		if (asked?.status !== "pending") setAsked(null);
	};
	return (
		<div>
			<button
				type="button"
				onClick={(event) => {
					// WebKit doesn't focus a clicked button, so the focus couldn't come back to it.
					event.currentTarget.focus();
					openAddProvider(choice);
				}}
			>
				Add a provider: {label}
			</button>
			{adding !== null ? (
				<Panel title={`Add a provider: ${label}`} opener={adding.opener} close={leave}>
					<p>
						Nothing is added until you finish in the approval window.{" "}
						{mode === "api-key"
							? "You enter your API key with the hub's command line tool, never on this page."
							: `This kind of provider needs no API key${mode === "none" ? " and works only on this computer, the one your DraftYak hub runs on" : ""}.`}
					</p>
					{mode !== "none" && (
						<p>
							A provider that doesn't run on this computer gets nothing until you also allow it for
							an account.
						</p>
					)}
					<ApprovalStep asked={asked} ask={() => void ask(null)} close={leave} />
				</Panel>
			) : (
				asked !== null && <RequestState asked={asked} />
			)}
		</div>
	);
}

function Providers({
	providers,
	intents,
}: Pick<AiRoutingScreenProps, "providers" | "intents">): ReactElement {
	const id = useId();
	// A mode that comes later brings its choice.
	const modes = useSyncExternalStore(aiModes.subscribe, aiModes.getSnapshot);
	const [adding, setAdding] = useState<Adding | null>(null);
	useEffect(
		() =>
			mountAddProviderFlow((choice) => {
				const { activeElement } = document;
				setAdding({ choice, opener: activeElement instanceof HTMLElement ? activeElement : null });
			}),
		[],
	);
	return (
		<section aria-labelledby={id}>
			<h3 id={id}>AI providers</h3>
			{providers.length === 0 ? (
				<p>No AI provider is set up.</p>
			) : (
				<p>The hub checks where each address leads. A provider's name doesn't count.</p>
			)}
			<ul>
				{providers.map((provider) => {
					const Slot = providerSlotOf(provider.mode)?.component;
					return (
						<li key={provider.id}>
							<p>
								<Whereabouts provider={provider} />.{" "}
								{provider.training === "no-train"
									? "You told DraftYak that it doesn't train on your content."
									: "It may train on what it gets."}
							</p>
							{Slot !== undefined && <Slot instanceId={provider.id} />}
						</li>
					);
				})}
			</ul>
			{providerChoices(modes).map((choice) => (
				<AddProvider
					key={choice.label}
					choice={choice}
					adding={adding !== null && isSameChoice(adding.choice, choice) ? adding : null}
					close={() => setAdding(null)}
					intents={intents}
				/>
			))}
		</section>
	);
}

/** Shows where each account's content may go for drafting. Approval happens elsewhere. */
export function AiRoutingScreen({
	providers,
	accounts,
	intents,
}: AiRoutingScreenProps): ReactElement {
	const id = useId();
	return (
		<section className="ai-routing" aria-labelledby={id}>
			<h2 id={id}>Where AI drafting may send your content</h2>
			<p>
				By default your content stays on this computer, the one your DraftYak hub runs on. An AI
				provider anywhere else gets an account's content only after you allow that provider for that
				account and confirm with your PIN in the approval window. Once the provider or the account
				changes, that no longer counts. If the provider goes back to what it was, it counts again,
				unless you stopped it. Stopping needs no PIN.
			</p>
			<Providers providers={providers} intents={intents} />
			{accounts.map((entry) => (
				<AccountRoutes
					key={entry.account.id}
					entry={entry}
					providers={providers}
					intents={intents}
				/>
			))}
		</section>
	);
}

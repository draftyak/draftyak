import type { Account } from "@draftyak/protocol/entities/account";
import type { RoutingDestination } from "@draftyak/protocol/entities/routing";
import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { displayTime } from "../../inbox/presentation.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import {
	type AddProviderRequest,
	mountAddProviderFlow,
	openAddProvider,
	PROVIDER_CHOICES,
	type ProviderChoice,
} from "./add-provider.ts";
import { providerSlots } from "./provider-slots.tsx";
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
}

export interface RoutingAccount {
	readonly account: Account;
	readonly allowed: readonly RoutingPermission[];
}

/**
 * The host owns these calls. Each rejects if the hub refused or didn't answer in time. Ids only: the
 * hub and the approval window look up everything else.
 */
export interface AiRoutingIntents {
	/** Resolves once the approval window is open; only the owner's PIN there allows the provider. */
	requestPermission(accountId: string, providerId: string): Promise<void>;
	/** Needs no approval. Resolves once the props show the result. */
	withdrawPermission(accountId: string, providerId: string): Promise<void>;
	/** Resolves once the approval window is open; the provider exists only after the owner finishes. */
	requestProvider(request: AddProviderRequest): Promise<void>;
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
const ALLOWABLE: readonly (RoutingDestination | null)[] = [
	"local-network",
	"cloud-no-train",
	"cloud",
];

const SENT: Readonly<Record<Account["channel"], string>> = {
	email:
		"For each draft, the messages of that conversation with their subjects and senders, and your " +
		"instruction, style notes and signature. Attachments aren't sent.",
	chat:
		"For each draft, the messages of that thread with their channel, authors and times, and your " +
		"instruction, style notes and signature. Files aren't sent.",
};

const encrypted = ({ endpoint }: RoutingProvider): boolean => endpoint.startsWith("https:");

/** Why the hub sends this provider nothing, whatever the owner allowed. */
function refusal(provider: RoutingProvider): string | null {
	const { destination, training } = provider;
	if (training !== "no-train") return "it may train on your content";
	if (destination === null) return "the hub couldn't check its address";
	if (destination.startsWith("cloud") && !encrypted(provider))
		return "the connection to its address isn't encrypted";
	return null;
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
	readonly status: "pending" | "accepted" | "failed";
}

/** Delivers one owner action at a time and keeps the raw error off the screen. */
function useOwnerAction<Value>(deliver: (value: Value) => Promise<void>) {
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
		let status: Sent<Value>["status"] = "accepted";
		try {
			await deliver(value);
		} catch {
			status = "failed";
		}
		// The props can show the result first; the answer no longer counts then.
		setSent((now) => (now === action ? { value, status } : now));
	};
	return [sent, send, setSent] as const;
}

/** Takes the focus while it is open and gives it back to the opener. */
function Panel({
	title,
	opener,
	close,
	children,
}: PanelProps & { readonly title: ReactNode; readonly children: ReactNode }): ReactElement {
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		heading.current?.focus();
		return () => {
			if (document.activeElement === document.body) opener?.focus();
		};
	}, [opener]);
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

/** The only way on from this screen, always behind the reliability notice. */
function ApprovalStep({
	request,
	close,
	children,
}: Pick<PanelProps, "close"> & {
	readonly request: () => Promise<void>;
	readonly children?: ReactNode;
}): ReactElement {
	const [sent, send] = useOwnerAction<void>(request);
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void send();
			}}
		>
			{children}
			<ReliabilityNotice />
			<p>
				This page can't approve anything. You confirm with your PIN in the approval window, and
				nothing changes before that.
			</p>
			<button type="submit" aria-disabled={sent?.status === "pending"}>
				Continue in the approval window
			</button>
			<button type="button" onClick={close}>
				{sent === null ? "Cancel" : "Close"}
			</button>
			<p role="status">
				{sent?.status === "pending"
					? "Opening the approval window"
					: sent?.status === "accepted"
						? "The approval window is open. Nothing changes until you confirm there."
						: ""}
			</p>
			{sent?.status === "failed" && (
				<p role="alert">The approval window may not be open. If you don't see it, try again.</p>
			)}
		</form>
	);
}

function Permission({
	account,
	provider,
	opener,
	close,
	intents,
}: RouteProps & PanelProps): ReactElement {
	const name = <bdi>{provider.name}</bdi>;
	return (
		<Panel
			title={
				<>
					Allow {name} to get content from {account.alias}
				</>
			}
			opener={opener}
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
			<ApprovalStep
				request={() => intents.requestPermission(account.id, provider.id)}
				close={close}
			>
				<label>
					<input type="checkbox" required /> I turned off model training at {name}, and its policy
					forbids training on this content.
				</label>
				{!encrypted(provider) && (
					<label>
						<input type="checkbox" required /> I manage this network. The connection isn't
						encrypted, so others on the network could read the content.
					</label>
				)}
			</ApprovalStep>
		</Panel>
	);
}

function ProviderRoute({
	account,
	provider,
	since,
	intents,
}: RouteProps & {
	/** When the owner allowed it, if they did. */
	readonly since: number | undefined;
}): ReactElement {
	const [opener, setOpener] = useState<HTMLElement | null>(null);
	const [sent, send, setSent] = useOwnerAction<number>(() =>
		intents.withdrawPermission(account.id, provider.id),
	);
	const refused = refusal(provider);
	const allowable =
		since === undefined &&
		refused === null &&
		account.status === "active" &&
		ALLOWABLE.includes(provider.destination);
	// An open panel or a withdrawal must not outlive the state it was about.
	if (opener !== null && !allowable) setOpener(null);
	if (sent !== null && sent.value !== since) setSent(null);
	const allowedAt = displayTime(since ?? null);
	const name = <bdi>{provider.name}</bdi>;
	return (
		<li>
			<p>
				<Whereabouts provider={provider} />
			</p>
			<p role="status">
				{sent?.status === "pending" ? (
					"Withdrawing the permission"
				) : since !== undefined ? (
					<>
						Allowed since <time dateTime={allowedAt.dateTime ?? undefined}>{allowedAt.text}</time>
						{refused !== null && `, but the hub sends it nothing now, because ${refused}`}
					</>
				) : refused !== null ? (
					`Not allowed, because ${refused}`
				) : provider.destination === "local" ? (
					"Allowed by default, because it runs on this computer"
				) : (
					"Not allowed"
				)}
			</p>
			{(allowable || since !== undefined) && (
				<button
					type="button"
					aria-disabled={sent?.status === "pending"}
					aria-expanded={allowable ? opener !== null : undefined}
					onClick={(event) => {
						if (since !== undefined) void send(since);
						else setOpener(opener === null ? event.currentTarget : null);
					}}
				>
					{allowable ? "Allow" : "Stop allowing"} {name} for {account.alias}
				</button>
			)}
			{sent?.status === "failed" && (
				<p role="alert">
					The permission wasn't withdrawn, so {name} may still get content from {account.alias}. Try
					again.
				</p>
			)}
			{opener !== null && (
				<Permission
					// Changed facts need a new acknowledgement.
					key={JSON.stringify(provider)}
					account={account}
					provider={provider}
					opener={opener}
					close={() => setOpener(null)}
					intents={intents}
				/>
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
	return (
		<section aria-labelledby={id}>
			<h3 id={id}>
				{account.alias} ({account.channel === "email" ? "Gmail" : "Slack"})
			</h3>
			<p>
				Its content may go to: this computer
				{allowed.length === 0 && " only"}
				{allowed.map(({ providerId }) => {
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
					one.
				</p>
			)}
			<ul>
				{providers.map((provider) => (
					<ProviderRoute
						key={provider.id}
						account={account}
						provider={provider}
						since={allowed.find(({ providerId }) => providerId === provider.id)?.since}
						intents={intents}
					/>
				))}
			</ul>
		</section>
	);
}

function Providers({
	providers,
	intents,
}: Pick<AiRoutingScreenProps, "providers" | "intents">): ReactElement {
	const id = useId();
	const [adding, setAdding] = useState<{
		readonly choice: ProviderChoice;
		readonly opener: HTMLElement | null;
	} | null>(null);
	useEffect(
		() =>
			mountAddProviderFlow((choice) => {
				const { activeElement } = document;
				setAdding({ choice, opener: activeElement instanceof HTMLElement ? activeElement : null });
			}),
		[],
	);
	const close = (): void => setAdding(null);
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
					const Slot = providerSlots.find((slot) => slot.mode === provider.mode)?.component;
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
			{PROVIDER_CHOICES.map((choice) => (
				<button
					key={choice.label}
					type="button"
					onClick={(event) => {
						// WebKit doesn't focus a clicked button, so the focus couldn't come back to it.
						event.currentTarget.focus();
						openAddProvider(choice);
					}}
				>
					Add a provider: {choice.label}
				</button>
			))}
			{adding !== null && (
				<Panel
					key={adding.choice.label}
					title={`Add a provider: ${adding.choice.label}`}
					opener={adding.opener}
					close={close}
				>
					<p>
						Nothing is added until you finish in the approval window.{" "}
						{adding.choice.mode === "api-key"
							? "You enter your API key with the hub's command line tool, never on this page."
							: "This kind of provider needs no API key."}
					</p>
					<p>
						A provider that doesn't run on this computer gets nothing until you also allow it for an
						account.
					</p>
					<ApprovalStep
						request={() =>
							intents.requestProvider({ plugin: adding.choice.plugin, mode: adding.choice.mode })
						}
						close={close}
					/>
				</Panel>
			)}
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
				account and confirm with your PIN in the approval window. Stopping needs no PIN.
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

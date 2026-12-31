import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import {
	type FormEvent,
	Fragment,
	type ReactElement,
	type RefObject,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { aiModes } from "../ai-mode-store.ts";
import { providerSlotOf } from "../ai-modes.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import type {
	AiRoutingIntents,
	AiRoutingScreenProps,
	ProviderAnswer,
	RoutingAbilities,
	RoutingProvider,
} from "./AiRoutingScreen.tsx";
import {
	billingMode,
	isLocal,
	isSameChoice,
	mountAddProviderFlow,
	openAddProvider,
	type ProviderChoice,
	providerChoices,
} from "./add-provider.ts";
import {
	keyProblem,
	ModelField,
	PROBLEMS,
	readServer,
	type ServerDraft,
	ServerFields,
	type ServerProblem,
	TrainingFields,
} from "./ProviderFields.tsx";
import type { NewProvider, ProviderChange } from "./provider-port.ts";
import {
	NOT_IN_THIS_VERSION,
	Panel,
	type PanelProps,
	RequestState,
	type Sent,
	useOwnerAction,
	Whereabouts,
} from "./routing-parts.tsx";

const FAILURES: Readonly<
	Record<Exclude<ProviderAnswer, "done" | "added" | "key-missing">, string>
> = {
	refused: "The hub refused this. This device may not have the right to change AI providers.",
	changed:
		"This provider was changed elsewhere, so nothing was saved. Check what the form shows now.",
	unavailable: NOT_IN_THIS_VERSION,
	invalid: "The hub didn't accept this. Check what you entered.",
	limit: "The hub can't hold more AI providers. Remove one first.",
};
const UNANSWERED =
	"DraftYak couldn't confirm that this was saved. Check the list of AI providers before you try again.";

const WITH_KEY =
	"It needs your own API key. This page never sees one: once the provider is added, the approval window opens and takes the key. The provider gets nothing until you also allow it for an account.";
const WITHOUT_KEY =
	"This kind of provider needs no API key. A provider that doesn't run on this computer gets nothing until you also allow it for an account.";
const ELSEWHERE =
	"A server on another computer needs an address that starts with https, and your own API key. A server on this computer, the one your DraftYak hub runs on, needs neither.";
const ON_THIS_COMPUTER =
	"It needs no API key and works only on this computer, the one your DraftYak hub runs on.";
/** What follows from the answer about training where no account needs a permission. */
const ONCE_ADDED: Readonly<Record<TrainingPosture, string>> = {
	"no-train": "Your accounts may use it once it's added.",
	"may-train": "Your accounts can't use it as long as it may train on your content.",
};

const isSaved = (answer: string | null): boolean =>
	answer === "done" || answer === "added" || answer === "key-missing";

/** Why the last try saved nothing. The form that it came from stays open. */
function Failure({
	sent,
}: {
	readonly sent: Sent<unknown, ProviderAnswer> | null;
}): ReactElement | null {
	const status = sent?.status ?? "pending";
	if (status === "pending" || status === "done" || status === "added" || status === "key-missing")
		return null;
	return <p role="alert">{status === "unanswered" ? UNANSWERED : FAILURES[status]}</p>;
}

const FIRST_SERVER: ServerDraft = {
	origin: "http://127.0.0.1:11434",
	typed: "",
	format: "json_schema",
};

/** Checks the server that the owner chose and brings a wrong address back into view. */
function useServer(first: ServerDraft, can: RoutingAbilities) {
	const [draft, setDraft] = useState(first);
	const [problem, setProblem] = useState<ServerProblem | null>(null);
	const address = useRef<HTMLInputElement>(null);
	const id = useId();
	const read = () => {
		const answer = readServer(draft, can);
		if (!("problem" in answer)) return answer.server;
		setProblem(answer.problem);
		address.current?.focus();
		return null;
	};
	const change = (next: ServerDraft): void => {
		setDraft(next);
		setProblem(null);
	};
	return { read, fields: { draft, change, problem, id, address }, draft };
}

function AddForm({
	choice,
	can,
	sent,
	add,
	close,
}: Pick<PanelProps, "close"> & {
	readonly choice: ProviderChoice;
	readonly can: RoutingAbilities;
	readonly sent: Sent<NewProvider, ProviderAnswer> | null;
	readonly add: (provider: NewProvider) => void;
}): ReactElement {
	const radios = useId();
	const [name, setName] = useState("");
	const [model, setModel] = useState("");
	const [training, setTraining] = useState<TrainingPosture | null>(null);
	const { read, fields, draft } = useServer(FIRST_SERVER, can);
	const pending = sent?.status === "pending";
	const address = draft.origin === "other" ? draft.typed.trim() : draft.origin;
	const keyed = billingMode(choice, address) === "api-key";
	const missing = keyed ? keyProblem(can) : null;
	const submit = (event: FormEvent): void => {
		event.preventDefault();
		if (training === null) return;
		const server = choice.hosted ? null : read();
		if (server === null && !choice.hosted) return;
		const [profile] = choice.profiles;
		add({ name, pluginId: choice.plugin, profile, model, training, server });
	};
	return (
		<form onSubmit={submit}>
			<label>
				Name, for you to recognize it{" "}
				<input
					type="text"
					autoComplete="off"
					required
					maxLength={64}
					pattern="[!-~](?:[ -~]*[!-~])?"
					title="Plain letters, digits and signs, without a space at either end"
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
				/>
			</label>
			{!choice.hosted && <ServerFields {...fields} />}
			<ModelField value={model} change={setModel} />
			<TrainingFields name={radios} value={training} change={setTraining} />
			<p>
				{keyed
					? missing === null
						? WITH_KEY
						: PROBLEMS[missing]
					: choice.mode !== "none"
						? WITHOUT_KEY
						: draft.origin === "other"
							? ELSEWHERE
							: `${ON_THIS_COMPUTER} ${training === null ? "" : ONCE_ADDED[training]}`}
			</p>
			<ReliabilityNotice />
			<button type="submit" aria-disabled={pending}>
				{keyed && missing === null ? "Add it and open the approval window" : "Add it"}
			</button>
			<button type="button" onClick={close}>
				{sent === null ? "Cancel" : "Close"}
			</button>
			<p role="status">{pending ? "Adding the provider" : ""}</p>
			<Failure sent={sent} />
		</form>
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
	providers,
	can,
	intents,
}: Pick<AiRoutingScreenProps, "can" | "providers" | "intents"> & {
	readonly choice: ProviderChoice;
	/** Set while this choice's panel is open. */
	readonly adding: Adding | null;
	readonly close: () => void;
}): ReactElement {
	const { label } = choice;
	const [sent, send, setSent] = useOwnerAction<NewProvider, ProviderAnswer>((provider) =>
		intents.addProvider(provider),
	);
	const leave = (): void => {
		close();
		// Neither an answer on its way nor what was added is lost with the panel.
		if (sent?.status !== "pending" && !isSaved(sent?.status ?? null)) setSent(null);
	};
	const add = async (provider: NewProvider): Promise<void> => {
		if (isSaved(await send(provider))) close();
	};
	const name = <bdi>{sent?.value.name}</bdi>;
	/** An old answer says nothing anymore about a provider that is gone again. */
	const listed = providers.some((known) => known.name === sent?.value.name);
	return (
		<div>
			<button
				type="button"
				onClick={(event) => {
					// WebKit doesn't focus a clicked button, so the focus couldn't come back to it.
					event.currentTarget.focus();
					if (isSaved(sent?.status ?? null)) setSent(null);
					openAddProvider(choice);
				}}
			>
				Add a provider: {label}
			</button>
			{adding !== null && (
				<Panel title={`Add a provider: ${label}`} opener={adding.opener} close={leave}>
					<AddForm
						choice={choice}
						can={can}
						sent={sent}
						add={(provider) => void add(provider)}
						close={leave}
					/>
				</Panel>
			)}
			<p role="status">
				{sent?.status === "pending" && adding === null && "Adding the provider"}
				{listed && sent?.status === "added" && (
					<>
						{name} was added.
						{choice.mode !== "none" && " Go on with its settings in the list above."}
					</>
				)}
				{listed && sent?.status === "done" && (
					<>
						{name} was added, and the approval window for its key was opened. If you didn't enter
						the key there, use its button above.
					</>
				)}
			</p>
			{listed && sent?.status === "key-missing" && (
				<p role="alert">
					{name} was added, but the approval window for its key didn't open. It gets nothing until
					you enter the key with its button above.
				</p>
			)}
			{adding === null && <Failure sent={sent} />}
		</div>
	);
}

function ChangeForm({
	provider,
	news,
	can,
	sent,
	save,
	close,
}: Pick<PanelProps, "close"> & {
	readonly provider: RoutingProvider;
	/** Set if the form started over since the owner opened it. */
	readonly news: boolean;
	readonly can: RoutingAbilities;
	readonly sent: Sent<unknown, ProviderAnswer> | null;
	readonly save: (change: ProviderChange) => void;
}): ReactElement {
	const radios = useId();
	const [model, setModel] = useState(provider.model ?? "");
	/** The answers about training by address. None of them counts for another address. */
	const [answers, setAnswers] = useState<Readonly<Record<string, TrainingPosture>>>({
		[provider.endpoint]: provider.training,
	});
	const { read, fields, draft } = useServer({ ...FIRST_SERVER, origin: "" }, can);
	const pending = sent?.status === "pending";
	const asked = !provider.hosted && draft.origin !== "" ? readServer(draft, can) : null;
	// What isn't an address yet counts as a new one.
	const target =
		asked === null
			? provider.endpoint
			: "server" in asked
				? asked.server.endpoint
				: JSON.stringify(draft);
	const moves = target !== provider.endpoint;
	const training = answers[target] ?? null;
	/** What every account needs once its permission and its choice have ended. */
	const again = (moves ? isLocal(target) : provider.destination === "local")
		? "choose it again for each account"
		: "allow it again with your PIN and choose it again, for each account";
	const submit = (event: FormEvent): void => {
		event.preventDefault();
		if (training === null) return;
		const server = asked === null ? null : read();
		if (asked !== null && server === null) return;
		const change: ProviderChange = {
			configurationRevision: provider.revision,
			...(model === provider.model ? {} : { model }),
			...(training === provider.training && !moves ? {} : { training }),
			...(server === null ? {} : { server }),
		};
		if (Object.keys(change).length === 1) close();
		else save(change);
	};
	return (
		<form onSubmit={submit}>
			{/* While a save is on its way, the change can be its own. */}
			{news && !pending && sent?.status !== "changed" && (
				<p role="alert">
					<bdi>{provider.name}</bdi> has changed since you opened this, so the form started over
					with what the hub has now.
				</p>
			)}
			<ModelField value={model} change={setModel} />
			{provider.hosted ? (
				<p>Its address is fixed. To use another one, add another provider.</p>
			) : (
				<ServerFields {...fields} kept={provider.endpoint} />
			)}
			{moves && (
				<p>
					A new address deletes the API key that the hub keeps for this provider, if it has one. It
					also ends every account's permission and choice for it, and the old address doesn't bring
					them back. You answer about training again here, and then you {again}.
				</p>
			)}
			<TrainingFields
				name={radios}
				value={training}
				change={(answer) => setAnswers({ ...answers, [target]: answer })}
			/>
			{!moves && training === "may-train" && provider.training !== "may-train" && (
				<p>
					This answer ends every account's permission and choice for this provider. If you can
					answer no again later, that doesn't bring them back: you then {again}.
				</p>
			)}
			<button type="submit" aria-disabled={pending}>
				Save
			</button>
			<button type="button" onClick={close}>
				{sent === null ? "Cancel" : "Close"}
			</button>
			<p role="status">{pending ? "Saving" : ""}</p>
			<Failure sent={sent} />
		</form>
	);
}

interface RowProps {
	readonly provider: RoutingProvider;
	readonly can: RoutingAbilities;
	readonly intents: AiRoutingIntents;
}

function RemovePanel({
	provider,
	intents,
	opener,
	heir,
	close,
}: Omit<RowProps, "can"> &
	PanelProps & {
		readonly heir: RefObject<HTMLElement | null>;
	}): ReactElement {
	const name = <bdi>{provider.name}</bdi>;
	const [sent, send] = useOwnerAction<null>(() => intents.removeProvider(provider.id));
	const status = sent?.status;
	return (
		<Panel title={<>Remove {name}</>} opener={opener} heir={heir} close={close}>
			<p>
				The hub deletes this provider, its API key and every permission you gave for it. That
				doesn't take back what was already sent.
			</p>
			<button type="button" aria-disabled={status === "pending"} onClick={() => void send(null)}>
				Remove {name} now
			</button>
			<button type="button" onClick={close}>
				{sent === null ? "Cancel" : "Close"}
			</button>
			<p role="status">{status === "pending" ? "Removing the provider" : ""}</p>
			{status === "refused" && <p role="alert">{FAILURES.refused}</p>}
			{status === "unavailable" && <p role="alert">{NOT_IN_THIS_VERSION}</p>}
			{(status === "unanswered" || status === "changed") && (
				<p role="alert">
					DraftYak couldn't confirm that {name} was removed. Check whether the list still shows it,
					then try again.
				</p>
			)}
		</Panel>
	);
}

interface Opened {
	readonly panel: "change" | "remove";
	readonly opener: HTMLElement;
	/** The provider's revision at that time. */
	readonly revision: number;
}

function ProviderRow({
	provider,
	can,
	intents,
	heir,
}: RowProps & Pick<Parameters<typeof RemovePanel>[0], "heir">): ReactElement {
	const [opened, setOpened] = useState<Opened | null>(null);
	const [asked, ask, setAsked] = useOwnerAction<null>(() => intents.enterKey(provider.id));
	const [sent, send, setSent] = useOwnerAction<
		{ readonly change: ProviderChange; readonly moves: boolean },
		ProviderAnswer
	>(({ change }) => intents.changeProvider(provider.id, change));
	const { mode, model, state, training } = provider;
	const Slot = providerSlotOf(mode)?.component;
	const name = <bdi>{provider.name}</bdi>;
	const changeable = can.change && state !== "removing" && mode !== "other";
	const takesKey = mode === "api-key" && can.approvalWindow && state !== "removing";
	if (opened?.panel === "change" && !changeable) setOpened(null);
	useEffect(() => {
		// The hub tells this page nothing about keys, but the owner knows what they did in that window.
		const back = (): void => setAsked((now) => (now?.status === "done" ? null : now));
		window.addEventListener("focus", back);
		return () => window.removeEventListener("focus", back);
	}, [setAsked]);
	const close = (): void => {
		setOpened(null);
		if (sent?.status !== "pending") setSent(null);
	};
	const save = async (change: ProviderChange): Promise<void> => {
		// Another answer format alone can leave a server where it is.
		const moves = change.server !== undefined && change.server.endpoint !== provider.endpoint;
		if (isSaved(await send({ change, moves })))
			setOpened((now) => (now?.panel === "change" ? null : now));
	};
	const open = (panel: Opened["panel"], button: HTMLElement): void => {
		// WebKit doesn't focus a clicked button, so the focus couldn't come back to it.
		button.focus();
		if (sent?.status !== "pending") setSent(null);
		setOpened(
			opened?.panel === panel ? null : { panel, opener: button, revision: provider.revision },
		);
	};
	return (
		<li>
			<p>
				<Whereabouts provider={provider} />.{" "}
				{training === "no-train"
					? "You told DraftYak that it doesn't train on your content."
					: "It may train on what it gets."}
			</p>
			<p>
				{model === null ? (
					"It has no model yet, so it can't draft."
				) : (
					<>
						Model: <code>{model}</code>
					</>
				)}
				{state === "disabled" && ". It is turned off, so it gets nothing"}
				{state === "removing" && ". It is being removed and gets nothing"}
			</p>
			{Slot !== undefined && <Slot instanceId={provider.id} />}
			{takesKey && (
				<p>
					{can.enterKey
						? "You enter or replace the key in the approval window of the DraftYak desktop app, never on this page."
						: `Entering its key: ${NOT_IN_THIS_VERSION}`}
				</p>
			)}
			{takesKey && can.enterKey && (
				<button
					type="button"
					aria-disabled={asked?.status === "pending"}
					onClick={() => {
						if (isSaved(sent?.status ?? null)) setSent(null);
						void ask(null);
					}}
				>
					Enter the key for {name}
				</button>
			)}
			{changeable && (
				<button
					type="button"
					aria-expanded={opened?.panel === "change"}
					onClick={(event) => open("change", event.currentTarget)}
				>
					Change {name}
				</button>
			)}
			{can.remove && (
				<button
					type="button"
					aria-expanded={opened?.panel === "remove"}
					onClick={(event) => open("remove", event.currentTarget)}
				>
					{state === "removing" ? "Finish removing" : "Remove"} {name}
				</button>
			)}
			{asked !== null && <RequestState asked={asked} />}
			{opened?.panel === "change" ? (
				<Panel
					title={<>Change {name}</>}
					opener={opened.opener}
					heir={heir}
					version={provider.revision}
					close={close}
				>
					<ChangeForm
						// What the hub holds now replaces what the owner started from.
						key={provider.revision}
						provider={provider}
						news={opened.revision !== provider.revision}
						can={can}
						sent={sent}
						save={(change) => void save(change)}
						close={close}
					/>
				</Panel>
			) : (
				<>
					<p role="status">
						{sent?.status === "pending" && "Saving"}
						{isSaved(sent?.status ?? null) &&
							(sent?.value.moves && mode === "api-key"
								? "Saved. The hub needs your API key for the new address."
								: "Saved.")}
					</p>
					<Failure sent={sent} />
				</>
			)}
			{opened?.panel === "remove" && (
				<RemovePanel
					provider={provider}
					intents={intents}
					opener={opened.opener}
					heir={heir}
					close={close}
				/>
			)}
		</li>
	);
}

export function ProviderList({
	providers,
	removed,
	can,
	intents,
	heading,
}: Omit<AiRoutingScreenProps, "accounts"> & {
	readonly heading: RefObject<HTMLHeadingElement | null>;
}): ReactElement {
	const id = useId();
	const [adding, setAdding] = useState<Adding | null>(null);
	const status = useRef<HTMLParagraphElement>(null);
	// A mode that comes later brings its choice.
	const modes = useSyncExternalStore(aiModes.subscribe, aiModes.getSnapshot);
	const { add, approvalWindow, enterKey } = can;
	// A hosted provider can't work without the window that takes its key and the owner's permission.
	const offered = useMemo(
		() =>
			(add ? providerChoices(modes) : []).filter(
				({ hosted, mode }) => !hosted || (approvalWindow && (enterKey || mode !== "api-key")),
			),
		[add, approvalWindow, enterKey, modes],
	);
	useEffect(
		() =>
			mountAddProviderFlow((choice) => {
				const { activeElement } = document;
				setAdding({ choice, opener: activeElement instanceof HTMLElement ? activeElement : null });
			}, offered),
		[offered],
	);
	return (
		<section aria-labelledby={id}>
			<h3 id={id} ref={heading} tabIndex={-1}>
				AI providers
			</h3>
			<p role="status" ref={status} tabIndex={-1}>
				{removed.map(({ id: gone, name, notices }, index) => (
					<Fragment key={gone}>
						{index > 0 && " "}
						<bdi>{name}</bdi> was removed.
						{notices.length > 0 && (
							<>
								{" "}
								The hub couldn't confirm that everything ended at the provider (
								<code>{notices.join(", ")}</code>). Check your account there.
							</>
						)}
					</Fragment>
				))}
			</p>
			{removed.length > 0 && (
				<button
					type="button"
					onClick={() => {
						heading.current?.focus();
						intents.hideRemoved();
					}}
				>
					Hide this note
				</button>
			)}
			{providers.length === 0 ? (
				<p>No AI provider is set up.</p>
			) : (
				<p>The hub checks where each address leads. A provider's name doesn't count.</p>
			)}
			<ul>
				{providers.map((provider) => (
					<ProviderRow
						key={provider.id}
						provider={provider}
						can={can}
						intents={intents}
						heir={status}
					/>
				))}
			</ul>
			{!add && <p>Adding a provider: {NOT_IN_THIS_VERSION}</p>}
			{add && keyProblem(can) === "no-keys" && (
				<p>Adding a provider that needs your own API key: {NOT_IN_THIS_VERSION}</p>
			)}
			{offered.map((choice) => (
				<AddProvider
					key={`${choice.mode} ${choice.plugin}`}
					choice={choice}
					adding={adding !== null && isSameChoice(adding.choice, choice) ? adding : null}
					// A late answer closes only the panel that it belongs to.
					close={() => setAdding((now) => (now === adding ? null : now))}
					providers={providers}
					can={can}
					intents={intents}
				/>
			))}
		</section>
	);
}

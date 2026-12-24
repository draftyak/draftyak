import type { Account } from "@draftyak/protocol/entities/account";
import type { Conversation } from "@draftyak/protocol/entities/conversation";
import { type FormEvent, type ReactElement, useId, useLayoutEffect, useRef, useState } from "react";
import { conversationTitle, readConversation } from "../../inbox/presentation.ts";
import { billingSlotOf } from "../ai-modes.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import { automaticRefusalText, draftFailureText } from "./drafting-text.ts";
import "./ai-drafting.css";

/** One AI provider instance; `mode` is its billing mode. */
export interface DraftProvider {
	readonly id: string;
	readonly name: string;
	readonly model: string;
	readonly mode: string;
}

export interface DraftAttempt {
	/** Tells one attempt from the next, even if both went the same way. */
	readonly id: string;
	readonly startedBy: "owner" | "automatic";
	/** What this attempt used, whatever is chosen now. */
	readonly provider: DraftProvider;
	readonly result:
		| { readonly status: "drafting" }
		| { readonly status: "ready"; readonly draftId: string }
		| { readonly status: "failed"; readonly reason: string; readonly providerText: string | null };
}

export interface DraftingThread {
	readonly conversation: Conversation;
	readonly lastAttempt: DraftAttempt | null;
	/** Why the hub didn't draft this thread automatically. */
	readonly automaticRefusal: string | null;
}

export interface DraftingAccount {
	readonly account: Account;
	/** The AI provider instance the owner routed this account to. */
	readonly providerId: string | null;
	readonly automatic: boolean;
}

export interface DraftRequestIntent {
	readonly conversationId: string;
	readonly instanceId: string;
	/** The billing mode the owner saw, so the hub can refuse the request if it has changed. */
	readonly mode: string;
	readonly instruction: string;
}

/**
 * The host owns these calls. Each resolves once the props show its result, and rejects if the hub
 * refused or didn't answer in time.
 */
export interface AiDraftingIntents {
	requestDraft(request: DraftRequestIntent): Promise<void>;
	openSuggestion(draftId: string): void;
	saveStyleNotes(text: string): Promise<void>;
	/** Resolves once the admin operation is open; only the owner's PIN turns drafting on. */
	requestAutomaticDrafting(accountId: string): Promise<void>;
	stopAutomaticDrafting(accountId: string): Promise<void>;
}

export interface AiDraftingScreenProps {
	readonly thread: DraftingThread | null;
	readonly providers: readonly DraftProvider[];
	readonly accounts: readonly DraftingAccount[];
	readonly styleNotes: string;
	readonly intents: AiDraftingIntents;
}

interface Sent<Value> {
	readonly value: Value;
	readonly status: "pending" | "accepted" | "failed";
}

// The provider contract's limit, in code points.
const MAX_PROVIDER_TEXT = 2_000;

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

function ProviderFacts({ provider }: { readonly provider: DraftProvider }): ReactElement {
	return (
		<>
			<bdi>{provider.name}</bdi>, model <bdi>{provider.model}</bdi>, billing mode{" "}
			<bdi>{billingSlotOf(provider.mode)?.label ?? provider.mode}</bdi>
		</>
	);
}

function LastAttempt({
	attempt: { provider, result, startedBy },
	intents,
}: {
	readonly attempt: DraftAttempt;
	readonly intents: AiDraftingIntents;
}): ReactElement {
	const Failure = billingSlotOf(provider.mode)?.failure;
	return (
		<>
			<p>
				Last draft: started by {startedBy === "owner" ? "you" : "automatic drafting"}, with{" "}
				<ProviderFacts provider={provider} />.
			</p>
			{result.status === "ready" && (
				<button type="button" onClick={() => intents.openSuggestion(result.draftId)}>
					Open the suggestion
				</button>
			)}
			{result.status === "failed" && (
				<>
					<p role="alert">{draftFailureText(result.reason)}</p>
					{result.providerText !== null && (
						<>
							<p>The AI provider's own words:</p>
							<blockquote dir="auto">
								{[...result.providerText].slice(0, MAX_PROVIDER_TEXT).join("")}
							</blockquote>
						</>
					)}
					{Failure !== undefined && <Failure instanceId={provider.id} reason={result.reason} />}
					<p>DraftYak didn't try another provider. Ask again, or choose one yourself.</p>
				</>
			)}
		</>
	);
}

/** Without a thread it shows nothing and keeps the text, the choice and the request of its own. */
function ThreadDrafting({
	thread,
	providers,
	accounts,
	intents,
}: AiDraftingScreenProps): ReactElement | null {
	const id = useId();
	const lastAttempt = thread?.lastAttempt;
	const [instruction, setInstruction] = useState("");
	const [choice, setChoice] = useState(() => {
		const routed = accounts.find(({ account }) => account.id === thread?.conversation.accountId);
		return providers.find((provider) => provider.id === routed?.providerId);
	});
	const [sent, send, setSent] = useOwnerAction((request: DraftRequestIntent) =>
		intents.requestDraft(request),
	);
	const [seen, setSeen] = useState(lastAttempt?.id);
	// The owner's next attempt shows what became of the request, even if its answer was lost.
	if (lastAttempt?.startedBy === "owner" && lastAttempt.id !== seen) {
		setSeen(lastAttempt.id);
		setSent(null);
	}
	if (thread === null) return null;
	const { automaticRefusal, conversation } = thread;
	// A provider that is gone or bills another way now has to be chosen again.
	const chosen = providers.find(
		(provider) => provider.id === choice?.id && provider.mode === choice.mode,
	);
	const Billing = billingSlotOf(chosen?.mode)?.component;
	const requesting = sent?.status === "pending";
	const drafting = lastAttempt?.result.status === "drafting";
	const submit = (event: FormEvent): void => {
		event.preventDefault();
		if (drafting || chosen === undefined) return;
		const { id: instanceId, mode } = chosen;
		void send({ conversationId: conversation.id, instanceId, mode, instruction });
	};
	return (
		<>
			<p>
				Conversation: <bdi>{conversationTitle(conversation).text}</bdi>
			</p>
			{automaticRefusal !== null && (
				<p>
					Not drafted automatically. {automaticRefusalText(automaticRefusal)} You can still ask for
					a draft.
				</p>
			)}
			{providers.length === 0 ? (
				<p>Set up an AI provider before you ask for a draft.</p>
			) : (
				<>
					<fieldset>
						<legend>AI provider</legend>
						{providers.map((provider) => (
							<label key={provider.id}>
								<input
									type="radio"
									form={id}
									name={`${id}-provider`}
									required
									checked={provider === chosen}
									onChange={() => setChoice(provider)}
								/>
								<ProviderFacts provider={provider} />
							</label>
						))}
					</fieldset>
					{choice !== undefined && chosen === undefined && (
						<p role="alert">
							The provider you chose is gone or its billing mode changed. Choose again.
						</p>
					)}
					{/* Outside the form, so a slot's own controls can't ask for a draft. */}
					{chosen !== undefined && Billing !== undefined && (
						<Billing key={chosen.id} instanceId={chosen.id} />
					)}
					<form id={id} onSubmit={submit}>
						<label htmlFor={`${id}-instruction`}>What should the reply say? (optional)</label>
						<textarea
							id={`${id}-instruction`}
							value={instruction}
							onChange={(event) => setInstruction(event.currentTarget.value)}
						/>
						<button type="submit" aria-disabled={requesting || drafting}>
							Ask for a draft
						</button>
					</form>
				</>
			)}
			<p role="status">
				{requesting
					? "Sending your request"
					: drafting
						? "Writing a draft"
						: lastAttempt?.result.status === "ready"
							? "A suggestion is ready for your review"
							: ""}
			</p>
			{sent?.status === "failed" && (
				<p role="alert">
					DraftYak couldn't confirm your request, and it didn't try another provider. See if a new
					draft shows up here before you ask again. You can also shorten your text or choose another
					provider yourself.
				</p>
			)}
			{lastAttempt && <LastAttempt key={lastAttempt.id} attempt={lastAttempt} intents={intents} />}
		</>
	);
}

function StyleNotes({
	styleNotes,
	intents,
}: Pick<AiDraftingScreenProps, "styleNotes" | "intents">): ReactElement {
	const id = useId();
	const [edited, setEdited] = useState<string | null>(null);
	const saves = useRef(0);
	const [sent, send, setSent] = useOwnerAction(async (text: string) => {
		const save = ++saves.current;
		await intents.saveStyleNotes(text);
		// The hub's copy may be normalized, so follow it unless the owner typed on or saved again.
		if (save === saves.current) setEdited((now) => (now === text ? null : now));
	});
	if (edited === styleNotes) setEdited(null);
	// The hub has the text, even if its answer was lost.
	if (sent !== null && sent.status !== "accepted" && sent.value === styleNotes)
		setSent({ value: styleNotes, status: "accepted" });
	const saving = sent?.status === "pending";
	const saved = sent?.status === "accepted" && edited === null;
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (edited !== null) void send(edited);
			}}
		>
			<label htmlFor={id}>Your style notes, sent to the AI provider with every draft</label>
			<textarea
				id={id}
				value={edited ?? styleNotes}
				onChange={(event) => setEdited(event.currentTarget.value)}
			/>
			<button type="submit" aria-disabled={saving || edited === null}>
				Save style notes
			</button>
			<p role="status">{saving ? "Saving style notes" : saved ? "Style notes saved" : ""}</p>
			{sent?.status === "failed" && (
				<p role="alert">
					DraftYak couldn't confirm that your style notes were saved. Your text is still here. Try
					again, or make it shorter.
				</p>
			)}
		</form>
	);
}

function AutomaticDrafting({
	entry: { account, automatic, providerId },
	providers,
	intents,
}: Pick<AiDraftingScreenProps, "providers" | "intents"> & {
	readonly entry: DraftingAccount;
}): ReactElement {
	const [sent, send, setSent] = useOwnerAction((on: boolean) =>
		on ? intents.requestAutomaticDrafting(account.id) : intents.stopAutomaticDrafting(account.id),
	);
	// Once its result is in, a request must not block or describe a later change.
	if (sent !== null && sent.value === automatic) setSent(null);
	const provider = providers.find(({ id }) => id === providerId);
	const asking = sent?.status === "pending";
	const state = asking
		? "is being changed"
		: sent?.status === "accepted" && sent.value
			? "stays off until you confirm with your PIN in the approval window"
			: automatic
				? "is on"
				: "is off";
	return (
		<li>
			<p role="status">
				Automatic drafting for {account.alias} {state}
			</p>
			<p>
				AI provider:{" "}
				{provider !== undefined ? (
					<ProviderFacts provider={provider} />
				) : providerId === null ? (
					"none chosen"
				) : (
					"not available"
				)}
			</p>
			{account.channel === "email" || automatic ? (
				<button type="button" aria-disabled={asking} onClick={() => void send(!automatic)}>
					Turn {automatic ? "off" : "on"} automatic drafting for {account.alias}
				</button>
			) : (
				<p>Automatic drafting works for mail only.</p>
			)}
			{sent?.status === "failed" && (
				<p role="alert">
					Automatic drafting for {account.alias} couldn't be turned{" "}
					{sent.value ? "on" : "off and may still run"}. Try again.
				</p>
			)}
		</li>
	);
}

/** Asks for suggestions and shows how they went. Review and approval happen elsewhere. */
export function AiDraftingScreen(props: AiDraftingScreenProps): ReactElement {
	const { accounts, intents, providers, styleNotes, thread } = props;
	const id = useId();
	const conversation = thread && readConversation(thread.conversation);
	// Each conversation the owner looked at stays here, so coming back finds it as it was left.
	const [visited, setVisited] = useState<readonly string[]>([]);
	if (conversation && !visited.includes(conversation.id)) setVisited([...visited, conversation.id]);
	return (
		<section className="ai-drafting" aria-labelledby={id}>
			<h2 id={id}>AI drafting</h2>
			<ReliabilityNotice />
			<section aria-labelledby={`${id}-thread`}>
				<h3 id={`${id}-thread`}>Ask for a draft</h3>
				{thread === null ? (
					<p>Choose a conversation first.</p>
				) : (
					!conversation && <p role="alert">Conversation unavailable</p>
				)}
				{visited.map((key) => (
					<ThreadDrafting
						{...props}
						key={key}
						thread={thread && conversation?.id === key ? { ...thread, conversation } : null}
					/>
				))}
			</section>
			<section aria-labelledby={`${id}-notes`}>
				<h3 id={`${id}-notes`}>Style notes</h3>
				<StyleNotes styleNotes={styleNotes} intents={intents} />
			</section>
			<section aria-labelledby={`${id}-automatic`}>
				<h3 id={`${id}-automatic`}>Automatic drafting</h3>
				<p>
					DraftYak can prepare suggestions for mail sent directly to you by a contact it knows, when
					your mail provider confirms the sender. It leaves out bulk, list and no-reply mail and
					uses only a local model or a cloud provider that doesn't train on your data. Nothing is
					sent without your approval. Turning it on needs your PIN; turning it off doesn't.
				</p>
				<ul>
					{accounts.map((entry) => (
						<AutomaticDrafting
							key={entry.account.id}
							entry={entry}
							providers={providers}
							intents={intents}
						/>
					))}
				</ul>
			</section>
		</section>
	);
}

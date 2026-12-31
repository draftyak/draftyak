import type { ApiAiInstance, ApiDraftRun } from "@draftyak/client";
import {
	type KeyboardEvent,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	useId,
	useSyncExternalStore,
} from "react";
import { useKeptFocus } from "../../approvals/use-kept-focus.ts";
import type { ReadyDraft } from "../../composer/draft-controller.ts";
import { displayTime } from "../../inbox/presentation.ts";
import { keyedOccurrences } from "../../platform/keyed-occurrences.ts";
import { DraftFailureHelp } from "../ai-mode-parts.tsx";
import { aiModes } from "../ai-mode-store.ts";
import { billingSlotOf } from "../ai-modes.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import { billingMode } from "../ai-routing/add-provider.ts";
import { choiceFor } from "../ai-routing/providers-controller.ts";
import {
	askRefusalText,
	automaticRefusalText,
	draftFailureText,
	noProviderText,
	placeText,
} from "./drafting-text.ts";
import {
	type AskBlock,
	askBlock,
	type SuggestionAttempt,
	type SuggestionState,
	type Suggestions,
	suggestedRevision,
} from "./suggestions.ts";
import "./suggest-reply.css";

export interface SuggestReplyPanelProps {
	readonly suggestions: Suggestions;
	readonly snapshot: ReadyDraft;
	/** Why the hub didn't write a suggestion by itself, once it reports that for a conversation. */
	readonly automaticRefusal?: string | null;
	/** Shows the page where the owner chooses and sets up AI providers, if there is one. */
	readonly onOpenProviders?: (() => void) | undefined;
}

const BLOCKS: Readonly<Partial<Record<AskBlock, string>>> = {
	locked: "An approved send holds this reply, so you can't ask for a suggestion now.",
	waiting:
		"A send of this reply waits for your approval, so your hub can't write a suggestion now. If you change the reply and save it, that send is withdrawn, and then you can ask.",
	saving: "Wait until your text is saved, then ask.",
	undecided: "Decide first which text to keep, then ask.",
	"too-long": "What you wrote here is too long for your hub. Shorten it, then ask.",
};

/** What the owner can settle on the page with the AI providers: reasons of a route, then of a refusal. */
const SET_UP_THERE: ReadonlySet<string> = new Set([
	"not-chosen",
	"provider",
	"not-allowed",
	"NOT_CHOSEN",
	"NOT_ALLOWED",
	"DISABLED",
	"MODEL_MISSING",
	"KEY_MISSING",
	"CONSENT_MISSING",
]);

function readyText({ revision, superseded }: ReadyDraft, rev: number): string {
	if (revision.rev < rev) return "The suggestion is ready and is being loaded.";
	if (superseded && revision.rev === rev)
		return `The suggestion is revision ${rev}. Your own text is still in the editor. Choose above which one to keep.`;
	return revision.rev === rev
		? `The suggestion is in the editor now, as revision ${rev}. Check it before you use it.`
		: `The suggestion is revision ${rev}. The reply has changed since.`;
}

/** News about the newest request. What went wrong is told as an alert instead. */
function statusText(snapshot: ReadyDraft, attempt: SuggestionAttempt | null): string {
	if (attempt?.status === "asking") return "Asking your hub for a suggestion.";
	if (attempt?.status === "running") {
		if (attempt.stop === "asking") return "Stopping the suggestion.";
		if (attempt.unseen)
			return "Your hub doesn't answer at the moment. It may still be writing the suggestion.";
		return attempt.own
			? "The suggestion is being written. This can take a few minutes."
			: "A suggestion was already being written for this reply, so no second one was started.";
	}
	if (attempt?.status === "arrived") return readyText(snapshot, attempt.rev);
	if (attempt?.status !== "ended") return "";
	const { state, draftRev } = attempt.run;
	if (state === "CANCELLED") return draftFailureText("CANCELLED");
	return state === "SUCCEEDED" && draftRev !== null ? readyText(snapshot, draftRev) : "";
}

function problemText(attempt: SuggestionAttempt | null): string | undefined {
	if (attempt?.status === "declined") return askRefusalText(attempt.reason);
	if (attempt?.status === "running" && attempt.stop === "failed")
		return "Your hub didn't confirm that it stopped. The suggestion may still arrive.";
	return attempt?.status === "ended" && attempt.run.state === "FAILED"
		? `${draftFailureText(attempt.run.reason ?? "", attempt.run.destination)} No other AI provider was tried.`
		: undefined;
}

function tokensText(tokens: ApiDraftRun["tokens"]): string {
	// A provider that counts nothing leaves an empty count behind.
	if (tokens === null || (tokens.input === null && tokens.output === 0)) return "not known";
	return `${tokens.input ?? "an unknown number"} read, ${tokens.output} written`;
}

/** Nothing for a provider without a bill, such as a server on the hub's own computer. */
function WhoPays({ provider }: { readonly provider: ApiAiInstance }): ReactNode {
	const modes = useSyncExternalStore(aiModes.subscribe, aiModes.getSnapshot);
	const choice = choiceFor(provider, modes);
	const mode = choice === undefined ? "other" : billingMode(choice, provider.endpoint);
	const Billing = billingSlotOf(mode)?.component;
	return Billing !== undefined && <Billing key={provider.id} instanceId={provider.id} />;
}

/** Who gets what if the owner asks, and who pays for it. */
function WhoGetsWhat({ route }: Pick<SuggestionState, "route">): ReactElement {
	const missing = noProviderText(route?.refusal ?? null);
	if (missing !== null) return <p>{missing}</p>;
	const provider = route?.provider;
	return (
		<>
			<p>
				{provider ? <bdi>{provider.name}</bdi> : "The AI provider of this account"}
				{provider?.destination && `, which runs ${placeText(provider.destination)},`} gets the
				messages of this conversation and what you write here, but not the text of your reply.
			</p>
			{provider && <WhoPays provider={provider} />}
		</>
	);
}

/** What didn't fit into the request, or isn't for the people that the reply goes to. */
function leftOutTexts({
	omittedMessages,
	truncatedCharacters,
}: Pick<ApiDraftRun, "omittedMessages" | "truncatedCharacters">): readonly string[] {
	const texts: string[] = [];
	if (omittedMessages)
		texts.push(
			`${omittedMessages === 1 ? "1 message" : `${omittedMessages} messages`} of this conversation: the oldest if it is long, and mail that nobody you answer has sent or got`,
		);
	if (truncatedCharacters === 1) texts.push("1 character of a long message");
	else if (truncatedCharacters) texts.push(`${truncatedCharacters} characters of long messages`);
	return texts;
}

/** What a run used, and what the model wrote to the owner. Its words are never more than text. */
function RunFacts({
	run,
	provider,
	title,
}: {
	readonly run: ApiDraftRun;
	/** Undefined while the page doesn't know it, or if the hub has it no longer. */
	readonly provider: ApiAiInstance | undefined;
	readonly title: ReactNode;
}): ReactElement {
	const { destination, model, ownerNotes, questions, retryAt, state, tokens } = run;
	const id = useId();
	const running = state === "RUNNING";
	const wait = displayTime(retryAt);
	const leftOut = leftOutTexts(run);
	return (
		<section aria-labelledby={id}>
			<h4 id={id}>{title}</h4>
			<dl>
				{provider !== undefined && (
					<>
						<dt>AI provider</dt>
						<dd>
							<bdi>{provider.name}</bdi>
						</dd>
					</>
				)}
				<dt>Model</dt>
				<dd>
					<bdi>{model}</bdi>
				</dd>
				<dt>Where it runs</dt>
				<dd>
					{running && destination === null ? "nothing was sent to it yet" : placeText(destination)}
				</dd>
				{!running && (
					<>
						<dt>Tokens</dt>
						<dd>{tokensText(tokens)}</dd>
					</>
				)}
				{leftOut.length > 0 && (
					<>
						<dt>What the model wasn't shown</dt>
						{leftOut.map((text) => (
							<dd key={text}>{text}</dd>
						))}
					</>
				)}
				{wait.dateTime !== null && (
					<>
						<dt>The AI provider asks you to wait until</dt>
						<dd>
							<time dateTime={wait.dateTime}>{wait.text}</time>
						</dd>
					</>
				)}
				{ownerNotes !== null && ownerNotes.trim() !== "" && (
					<>
						<dt>What the model tells you</dt>
						<dd className="suggest-reply__words" dir="auto">
							{ownerNotes}
						</dd>
					</>
				)}
				{questions.length > 0 && (
					<>
						<dt>What the model couldn't know</dt>
						{keyedOccurrences(questions, (question) => question).map(({ key, value }) => (
							<dd key={key} className="suggest-reply__words" dir="auto">
								{value}
							</dd>
						))}
					</>
				)}
			</dl>
		</section>
	);
}

/** Asks for a suggestion that becomes the draft's next revision. It can't send or approve anything. */
export function SuggestReplyPanel({
	suggestions,
	snapshot,
	automaticRefusal = null,
	onOpenProviders,
}: SuggestReplyPanelProps): ReactElement | null {
	const { draft, revision, changed } = snapshot;
	const read = () => suggestions.get(draft.id);
	const state = useSyncExternalStore(suggestions.subscribe, read, read);
	const id = useId();
	const keptFocus = useKeptFocus();
	const { instruction, written, providers, route } = state;
	const block = askBlock(snapshot, state);
	// Once the reply is sent or dropped, it doesn't matter any more how a request went.
	const attempt = block === "never" ? null : state.attempt;
	const suggested = suggestedRevision(snapshot);
	const about = written !== null && written.id === suggested?.author.id ? written : null;
	const tried =
		attempt?.status === "running" ||
		(attempt?.status === "ended" && attempt.run.state !== "SUCCEEDED")
			? attempt.run
			: null;
	const providerOf = (run: ApiDraftRun): ApiAiInstance | undefined =>
		providers.find((provider) => provider.id === run.instanceId);
	const failed = tried?.state === "FAILED" ? tried : null;
	const failedAt = failed === null ? undefined : providerOf(failed);
	const problem = problemText(attempt);
	const setUp =
		block !== "never" &&
		(SET_UP_THERE.has(route?.refusal ?? "") ||
			(attempt?.status === "declined" && SET_UP_THERE.has(attempt.reason)));
	const why = block === null ? undefined : BLOCKS[block];
	const ask = ({ detail }: MouseEvent): void => {
		// The answer to the first click of a double click can bring a text that nobody has read yet.
		if (detail < 2) void suggestions.ask(draft.id, revision.rev);
	};
	const ignoreRepeatedKey = (event: KeyboardEvent): void => {
		if (event.repeat && event.key === "Enter" && event.target instanceof HTMLButtonElement)
			event.preventDefault();
	};
	if (block === "never" && about === null) return null;
	return (
		<section
			className="suggest-reply"
			aria-labelledby={`${id}-title`}
			onKeyDown={ignoreRepeatedKey}
			{...keptFocus}
		>
			<h3 id={`${id}-title`}>Suggest a reply</h3>
			<ReliabilityNotice />
			{block !== "never" && (
				<>
					<p>
						A suggestion becomes the next revision of this reply and takes the place of its text.
						The text before it stays in the revision history. No mail is sent.
					</p>
					<WhoGetsWhat route={route} />
					{automaticRefusal !== null && (
						<p>Not suggested automatically. {automaticRefusalText(automaticRefusal)}</p>
					)}
					<label htmlFor={`${id}-instruction`}>What should the reply say? (optional)</label>
					<textarea
						id={`${id}-instruction`}
						value={instruction}
						aria-invalid={block === "too-long" || undefined}
						aria-describedby={block === "too-long" ? `${id}-state` : undefined}
						onChange={(event) => suggestions.type(draft.id, event.currentTarget.value)}
					/>
					<button
						type="button"
						aria-disabled={block !== null || undefined}
						aria-describedby={`${id}-state`}
						onClick={ask}
					>
						Suggest a reply
					</button>
					{attempt?.status === "running" && (
						<button
							type="button"
							aria-disabled={attempt.stop === "asking" || undefined}
							onClick={() => void suggestions.stop(draft.id)}
						>
							Stop the suggestion
						</button>
					)}
				</>
			)}
			<div id={`${id}-state`}>
				<p role="status">{statusText(snapshot, attempt)}</p>
				{problem !== undefined && <p role="alert">{problem}</p>}
				{why !== undefined && <p>{why}</p>}
				{block === null && changed && (
					<p>
						Your text isn't saved. It stays in the editor when the suggestion comes, and then you
						choose between the two.
					</p>
				)}
			</div>
			{setUp && onOpenProviders !== undefined && (
				<button type="button" onClick={onOpenProviders}>
					Go to your AI providers
				</button>
			)}
			{failed !== null && failedAt !== undefined && (
				<DraftFailureHelp
					key={`${failed.id}-help`}
					pluginId={failedAt.pluginId}
					instanceId={failedAt.id}
					reason={failed.reason ?? ""}
				/>
			)}
			{tried !== null && tried.id !== about?.id && (
				<RunFacts
					key={tried.id}
					run={tried}
					provider={providerOf(tried)}
					title="About the last attempt"
				/>
			)}
			{about !== null && (
				<RunFacts
					key={about.id}
					run={about}
					provider={providerOf(about)}
					title={<>About the suggestion in revision {suggested?.rev}</>}
				/>
			)}
		</section>
	);
}

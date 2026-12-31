import type { Account } from "@draftyak/protocol/entities/account";
import { type ReactElement, useId, useLayoutEffect, useRef, useState } from "react";
import { billingSlotOf } from "../ai-modes.ts";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import "./ai-drafting.css";

/** One AI provider instance; `mode` is its billing mode. */
export interface DraftProvider {
	readonly id: string;
	readonly name: string;
	readonly model: string;
	readonly mode: string;
}

export interface DraftingAccount {
	readonly account: Account;
	/** The AI provider instance the owner routed this account to. */
	readonly providerId: string | null;
	/** "unconfirmed": the owner asked to turn it on, and that request still waits for their PIN. */
	readonly automatic: "off" | "unconfirmed" | "on";
}

export interface DraftingStyleNotes {
	readonly text: string;
	/** Every change of the notes raises it, also one from another device. */
	readonly version: number;
}

/**
 * The host owns these calls. Each resolves once the props show its result, and rejects if the hub
 * refused or didn't answer in time.
 */
export interface AiDraftingIntents {
	/** Saves over this version only. Resolves with the version of the saved notes. */
	saveStyleNotes(text: string, version: number): Promise<number>;
	/** Resolves once the admin operation is open; only the owner's PIN turns drafting on. */
	requestAutomaticDrafting(accountId: string): Promise<void>;
	stopAutomaticDrafting(accountId: string): Promise<void>;
}

export interface AiDraftingScreenProps {
	readonly providers: readonly DraftProvider[];
	readonly accounts: readonly DraftingAccount[];
	readonly styleNotes: DraftingStyleNotes;
	readonly intents: AiDraftingIntents;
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

function StyleNotes({
	styleNotes,
	intents,
}: Pick<AiDraftingScreenProps, "styleNotes" | "intents">): ReactElement {
	const id = useId();
	const field = useRef<HTMLTextAreaElement>(null);
	/** The owner's text, and the version of the notes that it was written on. */
	const [edited, setEdited] = useState<DraftingStyleNotes | null>(null);
	const saves = useRef(0);
	const [sent, send, setSent] = useOwnerAction(async ({ text, version }: DraftingStyleNotes) => {
		const save = ++saves.current;
		const saved = await intents.saveStyleNotes(text, version);
		// The hub's copy may be normalized, so follow it unless the owner typed on or saved again.
		if (save === saves.current)
			setEdited((now) => (now === null || now.text === text ? null : { ...now, version: saved }));
	});
	if (edited?.text === styleNotes.text) setEdited(null);
	// The hub has the text, even if its answer was lost.
	if (sent !== null && sent.status !== "accepted" && sent.value.text === styleNotes.text) {
		setSent({ ...sent, status: "accepted" });
		if (edited !== null) setEdited({ ...edited, version: styleNotes.version });
	}
	const saving = sent?.status === "pending";
	const failed = sent?.status === "failed" && edited !== null;
	// A running save changes the version itself.
	const overtaken = !saving && edited !== null && edited.version !== styleNotes.version;
	const decide = (next: DraftingStyleNotes | null): void => {
		// The pressed button leaves the screen, so the cursor goes back to the text.
		field.current?.focus();
		setEdited(next);
		if (next !== null) void send(next);
	};
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (edited !== null && !overtaken) void send(edited);
			}}
		>
			<label htmlFor={id}>Your style notes, sent to the AI provider with every draft</label>
			<textarea
				id={id}
				ref={field}
				value={edited?.text ?? styleNotes.text}
				onChange={({ currentTarget: { value: text } }) =>
					setEdited((now) => ({ text, version: now?.version ?? styleNotes.version }))
				}
			/>
			<button type="submit" aria-disabled={saving || edited === null || overtaken}>
				Save style notes
			</button>
			<p role="status">
				{saving
					? "Saving style notes"
					: overtaken
						? "Your style notes were changed somewhere else since. Your text is kept here."
						: sent?.status === "accepted" && edited === null
							? "Style notes saved"
							: ""}
			</p>
			{overtaken && (
				<>
					<details>
						<summary>Show the changed notes</summary>
						<pre dir="auto">{styleNotes.text}</pre>
					</details>
					<button
						type="button"
						onClick={() => decide({ text: edited.text, version: styleNotes.version })}
					>
						Save my text in place of the changed notes
					</button>
					<button type="button" onClick={() => decide(null)}>
						Drop my text and use the changed notes
					</button>
				</>
			)}
			{failed && !overtaken && (
				<p role="alert">
					DraftYak couldn't confirm that your style notes were saved. Your text is still here. Try
					again, or make it shorter.
				</p>
			)}
		</form>
	);
}

/** Why the hub drafts nothing by itself for an account, or null if it may. */
function unavailable({ channel, mode, status }: Account): string | null {
	if (channel !== "email") return "Automatic drafting works for mail only.";
	if (status === "disconnecting") return "This account is being disconnected.";
	if (status === "credential_lost") return "This account is signed out. Connect it again first.";
	if (status === "paused") return "This account is paused.";
	return mode === "full" ? null : "This account is only allowed to read.";
}

function AutomaticDrafting({
	entry: { account, automatic, providerId },
	providers,
	intents,
}: Pick<AiDraftingScreenProps, "providers" | "intents"> & {
	readonly entry: DraftingAccount;
}): ReactElement {
	const on = automatic === "on";
	const [sent, send, setSent] = useOwnerAction((turnOn: boolean) =>
		turnOn
			? intents.requestAutomaticDrafting(account.id)
			: intents.stopAutomaticDrafting(account.id),
	);
	// Once its result is in, a request must not block or describe a later change.
	if (sent !== null && (sent.value ? automatic !== "off" : !on)) setSent(null);
	const provider = providers.find(({ id }) => id === providerId);
	const Billing = billingSlotOf(provider?.mode)?.component;
	const asking = sent?.status === "pending";
	const unconfirmed = automatic === "unconfirmed";
	const why = unavailable(account);
	const state = asking
		? "is being changed"
		: unconfirmed
			? "stays off until you confirm with your PIN in the approval window"
			: on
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
					<>
						<bdi>{provider.name}</bdi>, model <bdi>{provider.model}</bdi>, billing mode{" "}
						<bdi>{billingSlotOf(provider.mode)?.label ?? provider.mode}</bdi>
					</>
				) : providerId === null ? (
					"none chosen"
				) : (
					"not available"
				)}
			</p>
			{provider !== undefined && Billing !== undefined && (
				<Billing key={provider.id} instanceId={provider.id} />
			)}
			{why !== null && <p>{why}</p>}
			{(on || why === null) && (
				<button
					type="button"
					aria-disabled={asking || unconfirmed}
					onClick={() => {
						if (!unconfirmed) void send(!on);
					}}
				>
					Turn {on ? "off" : "on"} automatic drafting for {account.alias}
				</button>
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

/** What the hub writes for the owner without being asked, and in which style. */
export function AiDraftingScreen({
	accounts,
	intents,
	providers,
	styleNotes,
}: AiDraftingScreenProps): ReactElement {
	const id = useId();
	return (
		<section className="ai-drafting" aria-labelledby={id}>
			<h2 id={id}>AI drafting</h2>
			<ReliabilityNotice />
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

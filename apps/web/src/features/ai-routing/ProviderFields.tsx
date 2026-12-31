import type { TrainingPosture } from "@draftyak/protocol/entities/tool";
import type { ReactElement, Ref } from "react";
import type { RoutingAbilities } from "./AiRoutingScreen.tsx";
import {
	type AddressProblem,
	isLocal,
	LOCAL_SERVERS,
	needsKey,
	serverEndpoint,
} from "./add-provider.ts";
import type { ProviderFormat, ProviderServer } from "./provider-port.ts";

const FORMATS: readonly { readonly format: ProviderFormat; readonly label: string }[] = [
	{ format: "json_schema", label: "JSON schema" },
	{ format: "json_object", label: "JSON object" },
	{ format: "ollama", label: "Ollama" },
];

/** What the owner chose or typed for a server of their own. */
export interface ServerDraft {
	/** One of the usual addresses, "other" for the typed one, or "" for the one it has. */
	readonly origin: string;
	readonly typed: string;
	readonly format: ProviderFormat;
}

export type ServerProblem = AddressProblem | "approval-window" | "no-keys";

export const PROBLEMS: Readonly<Record<ServerProblem, string>> = {
	malformed:
		"This isn't an address of a server. It looks like https://models.example, without a user name.",
	path: "Leave out what comes after the server's name and port. DraftYak adds the path itself.",
	name: "For a server on this computer use its number, 127.0.0.1, instead of localhost.",
	unencrypted:
		"The hub sends nothing to another computer over an unencrypted connection. Its address has to start with https.",
	"approval-window":
		"A server on another computer needs an API key, and only the approval window of the desktop app takes one.",
	"no-keys":
		"A server on another computer needs an API key, and this version of DraftYak can't take one.",
};

/** Why this page can't ask for a key, or null if it can. */
export function keyProblem({
	approvalWindow,
	enterKey,
}: RoutingAbilities): "approval-window" | "no-keys" | null {
	if (!approvalWindow) return "approval-window";
	return enterKey ? null : "no-keys";
}

/** The server the hub is asked to use, or why this page can't ask for it. */
export function readServer(
	{ origin, typed, format }: ServerDraft,
	can: RoutingAbilities,
): { readonly server: ProviderServer } | { readonly problem: ServerProblem } {
	const read = serverEndpoint(origin === "other" ? typed : origin, format);
	if ("problem" in read) return read;
	const problem = needsKey(read.endpoint) ? keyProblem(can) : null;
	if (problem !== null) return { problem };
	return { server: { endpoint: read.endpoint, format, allowPlaintextLan: false } };
}

export function ServerFields({
	draft,
	change,
	problem,
	kept,
	id,
	address,
}: {
	readonly draft: ServerDraft;
	readonly change: (draft: ServerDraft) => void;
	readonly problem: ServerProblem | null;
	/** The address the provider has now, if it can keep it. */
	readonly kept?: string;
	readonly id: string;
	readonly address: Ref<HTMLInputElement>;
}): ReactElement {
	return (
		<>
			<label>
				Server{" "}
				<select
					value={draft.origin}
					onChange={(event) => change({ ...draft, origin: event.currentTarget.value })}
				>
					{kept !== undefined && <option value="">Keep {kept}</option>}
					{LOCAL_SERVERS.map(({ label, origin }) => (
						<option key={origin} value={origin}>
							{label} on this computer ({origin})
						</option>
					))}
					<option value="other">Another address</option>
				</select>
			</label>
			{draft.origin === "other" && (
				<label>
					Address{" "}
					<input
						type="text"
						inputMode="url"
						autoComplete="off"
						spellCheck={false}
						required
						maxLength={2048}
						ref={address}
						value={draft.typed}
						aria-invalid={problem !== null}
						aria-describedby={problem === null ? undefined : id}
						onChange={(event) => change({ ...draft, typed: event.currentTarget.value })}
					/>
				</label>
			)}
			{problem !== null && (
				<p role="alert" id={id}>
					{PROBLEMS[problem]}
				</p>
			)}
			{draft.origin === "other" && (
				<p>
					For a server on this computer, write its number, 127.0.0.1, and not a name. The hub
					doesn't read this computer's own list of names.
				</p>
			)}
			{isLocal(draft.origin === "other" ? draft.typed.trim() : draft.origin) && (
				<p>
					For each draft, whatever program listens at that address gets the conversation. The hub
					can't tell whether it is your model server.
				</p>
			)}
			{draft.origin !== "" && (
				<>
					<label>
						Answer format{" "}
						<select
							value={draft.format}
							onChange={(event) => {
								const { value } = event.currentTarget;
								const found = FORMATS.find(({ format }) => format === value);
								if (found !== undefined) change({ ...draft, format: found.format });
							}}
						>
							{FORMATS.map(({ format, label }) => (
								<option key={format} value={format}>
									{label}
								</option>
							))}
						</select>
					</label>
					<p>
						Most servers know JSON schema. If drafts fail with one format, change it to the next
						one.
					</p>
				</>
			)}
		</>
	);
}

export function ModelField({
	value,
	change,
}: {
	readonly value: string;
	readonly change: (value: string) => void;
}): ReactElement {
	return (
		<label>
			Model, exactly as the provider names it{" "}
			<input
				type="text"
				autoComplete="off"
				autoCapitalize="none"
				spellCheck={false}
				required
				maxLength={256}
				pattern="[!-~]+"
				title="Letters, digits and signs without spaces"
				value={value}
				onChange={(event) => change(event.currentTarget.value)}
			/>
		</label>
	);
}

/** Never answered for the owner: the hub sends nothing to a provider that may train. */
export function TrainingFields({
	name,
	value,
	change,
}: {
	readonly name: string;
	readonly value: TrainingPosture | null;
	readonly change: (value: TrainingPosture) => void;
}): ReactElement {
	return (
		<fieldset>
			<legend>Does it train its models on what it gets?</legend>
			<label>
				<input
					type="radio"
					name={name}
					required
					checked={value === "no-train"}
					onChange={() => change("no-train")}
				/>{" "}
				No. I turned training off there, or its policy forbids training on this content.
			</label>
			<label>
				<input
					type="radio"
					name={name}
					required
					checked={value === "may-train"}
					onChange={() => change("may-train")}
				/>{" "}
				It may, or I don't know.
			</label>
			{value === "may-train" && (
				<p>The hub sends nothing to this provider until you can answer no.</p>
			)}
		</fieldset>
	);
}

import type { SyncPage } from "@draftyak/protocol/channel-v1";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { expect } from "vitest";
import type { ChannelPlugins } from "../../src/lifecycle/channel-services.ts";
import type { ChannelProcess } from "../../src/plugins/activation/channel-processes.ts";
import {
	type CallToolOptions,
	type InstanceOptions,
	type PluginActivation,
	type PluginHostRequestContext,
	PluginSupervisorError,
	type SupervisedProcess,
} from "../../src/plugins/supervisor/index.ts";

const USER = "https://gmail.googleapis.com/gmail/v1/users/me";

/** One call of a tool, as the plugin gets it. */
export interface StandInCall {
	readonly accountId: string;
	readonly mode: AccountMode | undefined;
	readonly tool: string;
	readonly args: { readonly mode?: string; readonly cursor?: string };
	readonly entry: ChannelProcess;
	/** Aborted with the call, and with the process. */
	readonly signal: AbortSignal;
	/** Asks Gmail for the mailbox's profile, as far as the broker lets a request through. */
	ask(): void;
	/** Saves the asked message as the broker does, half of it before `rest` and half after it. */
	save(raw: Uint8Array, rest?: Promise<unknown>): Promise<unknown>;
}
export type StandInAnswer = (call: StandInCall) => unknown;

export const page =
	(cursor: string, changes: SyncPage["changes"] = [], more = false): StandInAnswer =>
	() => ({ structuredContent: { cursor, changes, more }, content: [] });
/** What the plugin says once Gmail has refused a request. */
export const refused =
	(code: string): StandInAnswer =>
	(call) => {
		call.ask();
		return { isError: true, structuredContent: { code }, content: [] };
	};
/** What the supervisor says of a process that ended by itself. */
export const crashed: StandInAnswer = () => {
	throw new PluginSupervisorError("PLUGIN_EXITED");
};
export const rawMail = (providerId: string): Buffer =>
	Buffer.from(
		`From: Sender <sender@example.invalid>\r\nTo: owner@example.invalid\r\nSubject: ${providerId}\r\nMessage-ID: <${providerId}@example.invalid>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nDYTEST text of ${providerId}\r\n`,
	);

/** Rejects once the signal aborts. */
function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const end = (): void => reject(new PluginSupervisorError("CALL_CANCELLED"));
	if (signal.aborted) end();
	signal.addEventListener("abort", end, { once: true });
	return Promise.race([work, promise]);
}

class StandInProcess {
	readonly instanceId: string;
	readonly generation: string;
	readonly mode: AccountMode | undefined;
	readonly #gmail: StandInGmail;
	readonly #end = new AbortController();
	constructor(gmail: StandInGmail, instanceId: string, mode?: AccountMode) {
		this.#gmail = gmail;
		this.instanceId = instanceId;
		this.generation = gmail.generation;
		this.mode = mode;
	}
	get signal(): AbortSignal {
		return this.#end.signal;
	}
	callTool(tool: string, args: unknown, options: CallToolOptions = {}): Promise<unknown> {
		const { instanceId, mode, generation } = this;
		const signal = AbortSignal.any([this.signal, ...(options.signal ? [options.signal] : [])]);
		const entry = [...this.#gmail.attached].find(
			({ process }) => process.instanceId === instanceId,
		);
		if (!entry) throw new Error("The hub doesn't know the process");
		const context = {
			instanceId,
			generation,
			kind: "channel",
			invocation: options.invocation,
		} as PluginHostRequestContext;
		const call: StandInCall = {
			accountId: instanceId,
			mode,
			tool,
			args: args as StandInCall["args"],
			entry,
			signal,
			ask() {
				const params = { method: "GET", url: `${USER}/profile`, headers: [] };
				entry.admit?.(params as HostFetchParams, context);
			},
			async save(raw, rest) {
				const { message } = args as { message: { providerId: string } };
				const url = `${USER}/messages/${encodeURIComponent(message.providerId)}?format=raw`;
				const saveAs = { kind: "base64url-json-member", member: "raw" };
				entry.admit?.({ method: "GET", url, headers: [], saveAs } as HostFetchParams, context);
				const writer = entry.openRaw?.(context) ?? expect.unreachable();
				try {
					const half = Math.ceil(raw.length / 2);
					await writer.write(raw.subarray(0, half), signal);
					await untilAborted(signal, Promise.resolve(rest));
					await writer.write(raw.subarray(half), signal);
					return await writer.commit(signal);
				} catch (error) {
					await writer.abort();
					throw error;
				}
			},
		};
		this.#gmail.calls.push(call);
		return untilAborted(
			signal,
			Promise.try(() => this.#gmail.answer(call)),
		);
	}
	async stop(): Promise<void> {}
	async retire(): Promise<{ processes: number; cleanupFailures: number }> {
		this.#end.abort();
		this.#gmail.live.delete(this);
		return { processes: 1, cleanupFailures: 0 };
	}
}

/**
 * Stands in for the approved Gmail plugin and for the hub's side of its processes. After the answers
 * that a test lines up, no page brings anything new and every listed message has a short text.
 */
export class StandInGmail implements ChannelPlugins {
	generation = "1";
	/** Why the plugin doesn't start, while it is off. */
	refusal: Error | undefined;
	readonly pages: StandInAnswer[] = [];
	readonly texts: StandInAnswer[] = [];
	readonly calls: StandInCall[] = [];
	readonly live: Set<StandInProcess> = new Set();
	readonly attached: Set<ChannelProcess> = new Set();
	readonly #listed = new Map<string, EmailMessageChange>();

	readonly start: ChannelPlugins["start"] = async () => {
		if (this.refusal) throw this.refusal;
		const instance = (id: string, options: InstanceOptions = {}) => {
			for (const process of this.live)
				if (process.instanceId === id) throw new PluginSupervisorError("INSTANCE_CONFLICT");
			const process = new StandInProcess(this, id, options.accountMode);
			this.live.add(process);
			return process as unknown as SupervisedProcess;
		};
		return { generation: this.generation, instance } as PluginActivation;
	};
	readonly attach: ChannelPlugins["attach"] = (entry) => {
		this.attached.add(entry);
		return () => void this.attached.delete(entry);
	};

	async answer(call: StandInCall): Promise<unknown> {
		if (call.tool !== "channel_sync") return (this.texts.shift() ?? this.text)(call);
		const quiet = page(call.args.cursor ?? "gh1.p.1");
		const answer = (await (this.pages.shift() ?? quiet)(call)) as {
			structuredContent?: Partial<SyncPage>;
		};
		for (const change of answer.structuredContent?.changes ?? [])
			if (change.kind === "email.message") this.#listed.set(change.providerId, change);
		return answer;
	}
	/** Saves the asked message and gives what the plugin says of it. */
	readonly text: StandInAnswer = async (call) => {
		const { message } = call.args as { message?: { providerId: string } };
		const providerId = message?.providerId ?? "";
		const raw = await call.save(rawMail(providerId));
		return {
			structuredContent: { message: { ...this.#listed.get(providerId), raw } },
			content: [],
		};
	};

	/** Ends every process, as switching the plugin off or approving another version does. */
	async end(): Promise<void> {
		await Promise.all([...this.live].map((process) => process.retire()));
	}
}

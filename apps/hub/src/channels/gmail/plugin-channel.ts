import { addAbortListener } from "node:events";
import { PluginErrorResult } from "@draftyak/protocol/errors";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import type { CredentialRefresh } from "../../credentials/vault.ts";
import type { ChannelPlugins } from "../../lifecycle/channel-services.ts";
import type { ChannelProcess } from "../../plugins/activation/channel-processes.ts";
import { PluginActivationError } from "../../plugins/activation/index.ts";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import {
	type PluginActivation,
	type PluginHostRequestContext,
	PluginSupervisorError,
	type SupervisedProcess,
} from "../../plugins/supervisor/index.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import {
	GmailCallRequests,
	type GmailProfile,
	type GmailRawMessage,
	refuseRequest,
} from "./plugin-requests.ts";
import {
	GMAIL_REFUSALS,
	type GmailSignIn,
	GmailSignIns,
	type GmailSignInsOptions,
} from "./plugin-sign-in.ts";
import type {
	GmailBodyCall,
	GmailChannelCall,
	GmailChannelError,
	GmailChannelPort,
	GmailChannelReply,
} from "./sync-binding.ts";

const GMAIL_PLUGIN = "channel-gmail";
/** A plugin that is off comes back only when the owner switches it on, so nothing hurries. */
export const PLUGIN_OFF_RETRY_MS: number = 5 * 60_000;

export interface GmailPluginChannelOptions extends GmailSignInsOptions {
	/** The session's own, which starts the plugin and answers what its processes ask for. */
	readonly plugins: ChannelPlugins;
	/** Renews an account's Google tokens. */
	readonly refresh: CredentialRefresh;
	/** The account's next sync is due, as its plugin has seen a change. */
	readonly onChanged: (accountId: string) => void | Promise<void>;
}

export interface GmailPluginChannel extends GmailChannelPort {
	/** Ends the processes of accounts that are gone, have changed or lost their sign-in. */
	recheck(): void;
	/** Ends every call and every process. No later call is made. */
	close(): Promise<void>;
}

function failed(
	code: GmailChannelError["code"],
	retryAfterMs?: number,
	units = 0,
): Extract<GmailChannelReply, { kind: "error" }> {
	const error = Object.freeze({ code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
	return Object.freeze({ kind: "error", error, units });
}
const TRANSIENT = failed("TRANSIENT");
const PLUGIN_OFF = failed("TRANSIENT", PLUGIN_OFF_RETRY_MS);

/** The tool's own answer. The plugin's texts stay behind; its result is passed on unchecked. */
function replyOf(answer: unknown, { refusable, units }: GmailCallRequests): GmailChannelReply {
	const { isError, structuredContent: value } = Object(answer) as {
		readonly isError?: unknown;
		readonly structuredContent?: unknown;
	};
	if (isError === undefined || isError === false)
		return value !== null && typeof value === "object"
			? Object.freeze({ kind: "result", value, units })
			: failed("TRANSIENT", undefined, units);
	const { data } = PluginErrorResult.safeParse(value);
	const code = data?.code ?? "TRANSIENT";
	// The plugin can't tell the hub's own trouble from a refusal by Google.
	const passing = !refusable && GMAIL_REFUSALS.has(code);
	return failed(passing ? "TRANSIENT" : code, data?.retryAfterMs, units);
}

/** The promise's outcome, or a rejection once the signal aborts. The promise itself goes on. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const listener = addAbortListener(signal, () => reject(signal.reason));
		promise.then(resolve, reject).finally(() => listener[Symbol.dispose]());
	});
}

/** One account's process while its record, the plugin's generation and the handle stay the same. */
class AccountProcess {
	readonly account: MetadataAccountRef;
	readonly #process: SupervisedProcess;
	readonly #credential: string;
	readonly #profile: GmailProfile;
	readonly #detach: () => void;
	/** The calls that run, by the invocation that the supervisor gives with each request. */
	readonly #calls = new Map<unknown, GmailCallRequests>();
	readonly #admitted = new WeakSet<PluginHostRequestContext>();
	constructor(
		account: MetadataAccountRef,
		process: SupervisedProcess,
		credential: string,
		{ plugins, refresh, onChanged }: GmailPluginChannelOptions,
	) {
		const { accountId, generation, mode: accountMode } = account;
		this.account = account;
		this.#process = process;
		this.#credential = credential;
		this.#profile = accountMode === "read_only" ? "gmail-readonly-v1" : "gmail-v1";
		const entry: ChannelProcess = {
			process,
			accountId,
			generation,
			accountMode,
			profile: this.#profile,
			credential,
			refresh,
			admit: (params, context) => this.#admit(params, context),
			serves: (context) => this.#requestsOf(context) !== undefined,
			openRaw: (context) => this.#openRaw(context),
			changed: async () => {
				if (!process.signal.aborted) await onChanged(accountId);
			},
		};
		let detach: (() => void) | undefined = plugins.attach(Object.freeze(entry));
		this.#detach = () => {
			const leave = detach;
			detach = undefined;
			leave?.();
		};
		addAbortListener(process.signal, this.#detach);
	}

	/** Whether a call for this account, by this generation of the plugin, may use the process. */
	fits(account: MetadataAccountRef, activation: PluginActivation, credential: string): boolean {
		const { generation, pluginInstanceId, ownerEpoch, mode } = this.account;
		return (
			!this.#process.signal.aborted &&
			this.#process.generation === activation.generation &&
			this.#credential === credential &&
			generation === account.generation &&
			pluginInstanceId === account.pluginInstanceId &&
			ownerEpoch === account.ownerEpoch &&
			mode === account.mode
		);
	}

	#admit(params: HostFetchParams, context: PluginHostRequestContext): undefined {
		const requests = this.#calls.get(context.invocation) ?? refuseRequest("DENIED");
		requests.admit(params);
		this.#admitted.add(context);
	}

	/** The running call that an admitted request belongs to. A send is never admitted here. */
	#requestsOf(context: PluginHostRequestContext): GmailCallRequests | undefined {
		return this.#admitted.has(context) ? this.#calls.get(context.invocation) : undefined;
	}

	#openRaw(context: PluginHostRequestContext): JsonMemberWriter {
		return (this.#requestsOf(context) ?? refuseRequest("DENIED")).openRaw();
	}

	async call(
		tool: string,
		args: unknown,
		signal: AbortSignal,
		raw?: GmailRawMessage,
	): Promise<GmailChannelReply> {
		const requests = new GmailCallRequests(this.#profile, raw);
		const invocation = Object.freeze({});
		this.#calls.set(invocation, requests);
		try {
			const answer = await this.#process.callTool(tool, args, { signal, invocation });
			// The process may have been replaced since: then this answer is about an earlier account.
			return this.#process.signal.aborted
				? failed("TRANSIENT", undefined, requests.units)
				: replyOf(answer, requests);
		} catch (error) {
			if (this.#blocks(invocation, error, signal)) void this.#process.stop();
			return failed("TRANSIENT", undefined, requests.units);
		} finally {
			this.#calls.delete(invocation);
		}
	}

	/**
	 * Whether the process is better stopped at once, as the plugin never answers a call that was given
	 * up. After a call over its limit the supervisor would count a crash, and a few of those switch
	 * the plugin off for every mailbox, although only a line was slow.
	 */
	#blocks(invocation: unknown, error: unknown, signal: AbortSignal): boolean {
		// The calls wait for each other, so only the first one has reached the plugin.
		if (error instanceof PluginSupervisorError && error.code === "CALL_TIMEOUT")
			return this.#calls.keys().next().value === invocation;
		return signal.aborted && this.#calls.size === 1;
	}

	/** Refuses the process everything at once, and waits for its end. */
	async end(): Promise<void> {
		const ended = Promise.try(() => this.#process.retire());
		this.#detach();
		await ended.catch(() => undefined);
	}
}

/** What a call needs: the account's process, and the sign-in as it is before the call. */
interface Ready {
	readonly kind: "ready";
	readonly process: AccountProcess;
	readonly signIn: GmailSignIn;
}

class GmailPluginProcesses implements GmailPluginChannel {
	readonly #options: GmailPluginChannelOptions;
	readonly #signIns: GmailSignIns;
	readonly #accounts = new Map<string, AccountProcess>();
	/** The last start or replacement of each account's process. The next one waits for it. */
	readonly #turns = new Map<string, Promise<unknown>>();
	readonly #running = new Set<Promise<unknown>>();
	readonly #closed = new AbortController();
	#closing: Promise<void> | undefined;
	constructor(options: GmailPluginChannelOptions) {
		this.#options = Object.freeze({ ...options });
		this.#signIns = new GmailSignIns(options);
	}

	sync(call: Parameters<GmailChannelPort["sync"]>[0]): Promise<GmailChannelReply> {
		return this.#run(call, "channel_sync", call.request);
	}

	body(call: GmailBodyCall): Promise<GmailChannelReply> {
		const { message, openRaw: open } = call;
		const raw = { providerId: message.providerId, open: () => open() };
		return this.#run(call, "channel_body_fetch", { message }, raw);
	}

	#run(
		call: GmailChannelCall,
		tool: string,
		args: unknown,
		raw?: GmailRawMessage,
	): Promise<GmailChannelReply> {
		const running = this.#call(call, tool, args, raw).catch(() => TRANSIENT);
		this.#running.add(running);
		void running.then(() => this.#running.delete(running));
		return running;
	}

	async #call(
		{ account: given, signal: cancelled }: GmailChannelCall,
		tool: string,
		args: unknown,
		raw?: GmailRawMessage,
	): Promise<GmailChannelReply> {
		const signal = AbortSignal.any([cancelled, this.#closed.signal]);
		signal.throwIfAborted();
		const account = Object.freeze({ ...given });
		const start = this.#inTurn(account.accountId, () => this.#processOf(account));
		const found = await untilAborted(signal, start);
		if (found.kind !== "ready") return found;
		const reply = await found.process.call(tool, args, signal, raw);
		return signal.aborted ? reply : this.#judged(account, found.signIn, reply, signal);
	}

	/** A sign-in that ended stops the sync until its owner acts, so the hub looks for itself first. */
	async #judged(
		account: MetadataAccountRef,
		signIn: GmailSignIn,
		reply: GmailChannelReply,
		signal: AbortSignal,
	): Promise<GmailChannelReply> {
		if (reply.kind === "result") {
			this.#signIns.worked(account);
			return reply;
		}
		const { code } = reply.error;
		const meant = await this.#signIns
			.judge(account, signIn, code, signal)
			.catch(() => "TRANSIENT" as const);
		return meant === code ? reply : failed(meant, undefined, reply.units);
	}

	/** Does one thing after the other for each account. */
	#inTurn<T>(accountId: string, work: () => Promise<T>): Promise<T> {
		const turn = (this.#turns.get(accountId) ?? Promise.resolve()).then(work);
		this.#turns.set(
			accountId,
			turn.catch(() => undefined),
		);
		return turn;
	}

	/** The account's one process. An earlier one has to end before another is made. */
	async #processOf(account: MetadataAccountRef): Promise<Ready | GmailChannelReply> {
		const { accountId, mode } = account;
		let activation: PluginActivation;
		try {
			const starting = this.#options.plugins.start(GMAIL_PLUGIN);
			activation = await untilAborted(this.#closed.signal, starting);
		} catch (error) {
			// An approval has just replaced the version that was starting.
			const replaced = error instanceof PluginActivationError && error.code === "stale";
			return replaced ? TRANSIENT : PLUGIN_OFF;
		}
		const signIn = this.#signIns.read(account);
		if (typeof signIn === "string") return failed(signIn);
		const known = this.#accounts.get(accountId);
		if (known?.fits(account, activation, signIn.reference))
			return { kind: "ready", process: known, signIn };
		await this.#end(known);
		this.#closed.signal.throwIfAborted();
		const process = activation.instance(accountId, { accountMode: mode });
		try {
			const started = new AccountProcess(account, process, signIn.reference, this.#options);
			this.#accounts.set(accountId, started);
			return { kind: "ready", process: started, signIn };
		} catch (error) {
			// Kept, it would stand in the way of a process with another mode.
			await process.retire();
			throw error;
		}
	}

	async #end(known: AccountProcess | undefined): Promise<void> {
		await known?.end();
		if (known) this.#accounts.delete(known.account.accountId);
	}

	recheck(): void {
		for (const accountId of this.#accounts.keys())
			void this.#inTurn(accountId, async () => {
				const known = this.#accounts.get(accountId);
				if (known && typeof this.#signIns.read(known.account) === "string") await this.#end(known);
			}).catch(() => undefined);
	}

	close(): Promise<void> {
		this.#closing ??= this.#finish();
		return this.#closing;
	}

	async #finish(): Promise<void> {
		this.#closed.abort();
		await Promise.all(this.#turns.values());
		await Promise.all([...this.#accounts.values()].map((account) => account.end()));
		this.#accounts.clear();
		await Promise.all(this.#running);
	}
}

/**
 * The installed Gmail plugin, with one supervised process for each account. A process starts with
 * the account's first call and may ask Google for something only while a call runs.
 */
export function createGmailPluginChannel(options: GmailPluginChannelOptions): GmailPluginChannel {
	return new GmailPluginProcesses(options);
}

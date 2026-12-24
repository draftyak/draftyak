import { addAbortListener } from "node:events";
import { PluginErrorResult } from "@draftyak/protocol/errors";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import type { CredentialRefresh } from "../../credentials/vault.ts";
import { PluginActivationError, type PluginActivations } from "../../plugins/activation/index.ts";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import type {
	PluginActivation,
	PluginHostRequestContext,
	SupervisedProcess,
} from "../../plugins/supervisor/index.ts";
import type { HubStore, SqlReader } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import {
	GmailCallRequests,
	type GmailProfile,
	type GmailRawMessage,
	refuseRequest,
} from "./plugin-requests.ts";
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

/**
 * One account's plugin process, with everything the hub needs to answer its requests. Nothing about
 * the account ever comes from the process itself.
 */
export interface GmailPluginEntry {
	/** Its `instanceId` is the account's id: the accounts of a plugin all have one plugin instance. */
	readonly process: SupervisedProcess;
	/** The account as it was when the process was made. */
	readonly account: MetadataAccountRef;
	readonly profile: GmailProfile;
	/** The vault's reference of the account's Google tokens. */
	readonly credential: string;
	readonly refresh: CredentialRefresh;
	/** Takes every host/fetch of the process before the broker does: it counts it or refuses it. */
	readonly admit: (params: HostFetchParams, context: PluginHostRequestContext) => void;
	/** Whether the request was admitted and its call still runs. The broker answers no other one. */
	readonly serves: (context: PluginHostRequestContext) => boolean;
	/** The only place that an admitted request may save the raw message to. */
	readonly openRaw: () => JsonMemberWriter;
	/** For a plugin that reports a change at the provider. */
	readonly changed: () => Promise<void>;
}

export interface GmailPluginChannelOptions {
	readonly activations: Pick<PluginActivations, "start">;
	readonly store: Pick<HubStore, "read">;
	/**
	 * Lets the hub answer the requests of a process, until the returned function is called. It throws
	 * for an account that is no longer as the entry says.
	 */
	readonly attach: (entry: GmailPluginEntry) => () => void;
	readonly refresh: CredentialRefresh;
	/** The account's next sync is due, as its plugin has seen a change. */
	readonly onChanged: (accountId: string) => void | Promise<void>;
}

export interface GmailPluginChannel extends GmailChannelPort {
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
const SIGNED_OUT = failed("AUTH_REVOKED");
const PLUGIN_OFF = failed("TRANSIENT", PLUGIN_OFF_RETRY_MS);

/** The tool's own answer. The plugin's texts stay behind; its result is passed on unchecked. */
function replyOf(answer: unknown, units: number): GmailChannelReply {
	const { isError, structuredContent: value } = Object(answer) as {
		readonly isError?: unknown;
		readonly structuredContent?: unknown;
	};
	if (isError === undefined || isError === false)
		return value !== null && typeof value === "object"
			? Object.freeze({ kind: "result", value, units })
			: failed("TRANSIENT", undefined, units);
	const { data } = PluginErrorResult.safeParse(value);
	return failed(data?.code ?? "TRANSIENT", data?.retryAfterMs, units);
}

/** The promise's outcome, or a rejection once the signal aborts. The promise itself goes on. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const listener = addAbortListener(signal, () => reject(signal.reason));
		promise.then(resolve, reject).finally(() => listener[Symbol.dispose]());
	});
}

/** The tokens that the account signed in with, or the answer to a call that can't have them. */
function signIn(sql: SqlReader, account: MetadataAccountRef): string | GmailChannelReply {
	const { accountId, generation, pluginInstanceId } = account;
	const current = sql.get(
		"SELECT 1 FROM main.accounts WHERE id=? AND generation=? AND plugin_instance_id=? AND account_json IS NOT NULL",
		[accountId, generation, pluginInstanceId],
	);
	if (current === undefined) return TRANSIENT;
	const row = sql.get<{ reference: string }>(
		`SELECT id AS reference FROM main.gmail_credentials JOIN main.credentials ON id=credential_ref
		 WHERE account_id=? AND invalid_at IS NULL AND status IN ('active','refreshing')`,
		[accountId],
	);
	return row?.reference ?? SIGNED_OUT;
}

/** One account's process while its record, the plugin's generation and the handle stay the same. */
class AccountProcess {
	readonly #account: MetadataAccountRef;
	readonly #process: SupervisedProcess;
	readonly #credential: string;
	readonly #profile: GmailProfile;
	readonly #detach: () => void;
	/** The calls that run, by the invocation that the supervisor gives with each request. */
	readonly #calls = new Map<unknown, GmailCallRequests>();
	readonly #admitted = new WeakSet<PluginHostRequestContext>();
	#saving: GmailCallRequests | undefined;
	constructor(
		account: MetadataAccountRef,
		process: SupervisedProcess,
		credential: string,
		{ attach, refresh, onChanged }: GmailPluginChannelOptions,
	) {
		this.#account = account;
		this.#process = process;
		this.#credential = credential;
		this.#profile = account.mode === "read_only" ? "gmail-readonly-v1" : "gmail-v1";
		const entry: GmailPluginEntry = {
			process,
			account,
			profile: this.#profile,
			credential,
			refresh,
			admit: (params, context) => this.#admit(params, context),
			serves: (context) => this.#admitted.has(context) && this.#calls.has(context.invocation),
			openRaw: () => this.#saving?.openRaw() ?? refuseRequest("DENIED"),
			changed: async () => {
				if (!process.signal.aborted) await onChanged(account.accountId);
			},
		};
		let detach: (() => void) | undefined = attach(Object.freeze(entry));
		this.#detach = () => {
			const leave = detach;
			detach = undefined;
			leave?.();
		};
		addAbortListener(process.signal, this.#detach);
	}

	/** Whether a call for this account, by this generation of the plugin, may use the process. */
	fits(account: MetadataAccountRef, activation: PluginActivation, credential: string): boolean {
		const { generation, pluginInstanceId, ownerEpoch, mode } = this.#account;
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

	#admit(params: HostFetchParams, context: PluginHostRequestContext): void {
		const requests = this.#calls.get(context.invocation) ?? refuseRequest("DENIED");
		requests.admit(params);
		if (params.saveAs !== undefined) this.#saving = requests;
		this.#admitted.add(context);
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
				: replyOf(answer, requests.units);
		} catch {
			// The plugin never answers a cancelled call, and the next one would wait behind it.
			if (signal.aborted && this.#calls.size === 1) void this.#process.stop();
			return failed("TRANSIENT", undefined, requests.units);
		} finally {
			this.#calls.delete(invocation);
			if (this.#saving === requests) this.#saving = undefined;
		}
	}

	/** Refuses the process everything at once, and waits for its end. */
	async end(): Promise<void> {
		const ended = Promise.try(() => this.#process.retire());
		this.#detach();
		await ended.catch(() => undefined);
	}
}

class GmailPluginProcesses implements GmailPluginChannel {
	readonly #options: GmailPluginChannelOptions;
	readonly #accounts = new Map<string, AccountProcess>();
	/** The last start or replacement of each account's process. The next one waits for it. */
	readonly #turns = new Map<string, Promise<unknown>>();
	readonly #running = new Set<Promise<unknown>>();
	readonly #closed = new AbortController();
	#closing: Promise<void> | undefined;
	constructor(options: GmailPluginChannelOptions) {
		this.#options = Object.freeze({ ...options });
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
		{ account, signal: cancelled }: GmailChannelCall,
		tool: string,
		args: unknown,
		raw?: GmailRawMessage,
	): Promise<GmailChannelReply> {
		const signal = AbortSignal.any([cancelled, this.#closed.signal]);
		signal.throwIfAborted();
		const found = await untilAborted(signal, this.#inTurn(Object.freeze({ ...account })));
		return found instanceof AccountProcess ? found.call(tool, args, signal, raw) : found;
	}

	#inTurn(account: MetadataAccountRef): Promise<AccountProcess | GmailChannelReply> {
		const { accountId } = account;
		const turn = (this.#turns.get(accountId) ?? Promise.resolve())
			.then(() => this.#processOf(account))
			.catch(() => TRANSIENT);
		this.#turns.set(accountId, turn);
		return turn;
	}

	/** The account's one process. An earlier one has to end before another is made. */
	async #processOf(account: MetadataAccountRef): Promise<AccountProcess | GmailChannelReply> {
		const { activations, store } = this.#options;
		const { accountId, mode } = account;
		let activation: PluginActivation;
		try {
			activation = await untilAborted(this.#closed.signal, activations.start(GMAIL_PLUGIN));
		} catch (error) {
			// An approval has just replaced the version that was starting.
			const replaced = error instanceof PluginActivationError && error.code === "stale";
			return replaced ? TRANSIENT : PLUGIN_OFF;
		}
		const credential = store.read((sql) => signIn(sql, account));
		if (typeof credential !== "string") return credential;
		const known = this.#accounts.get(accountId);
		if (known?.fits(account, activation, credential)) return known;
		await known?.end();
		this.#accounts.delete(accountId);
		this.#closed.signal.throwIfAborted();
		const process = activation.instance(accountId, { accountMode: mode });
		try {
			const started = new AccountProcess(account, process, credential, this.#options);
			this.#accounts.set(accountId, started);
			return started;
		} catch (error) {
			// Kept, it would stand in the way of a process with another mode.
			await process.retire();
			throw error;
		}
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

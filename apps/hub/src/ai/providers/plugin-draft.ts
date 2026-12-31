import { addAbortListener } from "node:events";
import {
	aiProviderV1,
	type DraftOutcome,
	type DraftRequest,
	ModelId,
	type ModelInfo,
} from "@draftyak/protocol/ai-provider-v1";
import { checkToolResult, type ProbeResult } from "@draftyak/protocol/extension";
import { HOST_DRAFT_TOTAL_TIMEOUT_MS, type HostFetchResult } from "@draftyak/protocol/host-channel";
import {
	type AiProfile,
	type PluginManifestV1,
	validateManifest,
} from "@draftyak/protocol/manifest";
import type { CredentialVault } from "../../credentials/vault.ts";
import type { WorkDatabase, WorkScope } from "../../jobs/database.ts";
import {
	type AiProviderSettings,
	beginMessagesMetadataCall,
} from "../../plugins/broker/ai/index.ts";
import type {
	ProviderHttpBroker,
	ProviderHttpStream,
	ProviderNativeCurrentnessFence,
} from "../../plugins/broker/provider-http.ts";
import {
	isCurrentSupervisedRun,
	type PluginActivation,
	PluginHostRefusal,
	type PluginHostRequestContext,
	PluginSupervisorError,
	type SupervisedProcess,
} from "../../plugins/supervisor/index.ts";
import type { EndpointClassification } from "../../policy/classification.ts";
import { captureProviderConsentTarget, type ProviderConsentTarget } from "../../policy/consent.ts";
import {
	type DraftProvider,
	type DraftProviderCall,
	DraftProviderError,
	readDraftResult,
	readProviderResult,
} from "../provider.ts";
import {
	draftCandidate,
	draftTimeIsUp,
	metadataCandidate,
	RequestCredential,
} from "../provider-request.ts";
import {
	assertProviderCallOrigin,
	type ProviderCallOrigin,
	type ProviderOperation,
} from "./on-demand.ts";
import { readPluginSettings } from "./plugin-settings.ts";
import { openBoundedProviderStream } from "./streaming.ts";

/**
 * A test or a model list ends here, just below the 30 s that the plugin and the broker allow. A
 * draft has the supervisor's limits: 30 s without a sign of work, and ten minutes in all.
 */
const METADATA_MS = 29_000;
/**
 * How long the hub's own work for a call may outlast it: more than an address lookup takes, and more
 * than the supervisor leaves a plugin to answer a call that was cut.
 */
const SETTLE_MS = 6_000;
/** The most a provider may stream for one draft, with everything it sends around the text. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export interface PluginDraftProviderOptions {
	/** A live generation of an AI provider plugin, and its manifest, which names the profile. */
	readonly plugin: {
		readonly activation: PluginActivation;
		readonly manifest: PluginManifestV1;
	};
	readonly database: WorkDatabase;
	/** Stays the caller's, who closes it after the provider. */
	readonly broker: ProviderHttpBroker;
	/** For a profile whose broker must know each call: its broker for this one, until `close`. */
	readonly openCall?: (operation: ProviderOperation, signal: AbortSignal) => ProviderCallBroker;
	/** Its profile is the plugin's and its endpoint the full address a draft is posted to. */
	readonly target: ProviderConsentTarget;
	readonly model: string;
	/**
	 * What the request must hold besides the draft. The plugin gets its part of them when it starts,
	 * and its request has to match them exactly. Settings it can't take open no provider.
	 */
	readonly settings: AiProviderSettings;
	/** Only an owner's server may do without one, and then it is asked only on this computer. */
	readonly credential?:
		| {
				readonly vault: CredentialVault;
				readonly reference: string;
				/** "provider-key", or the registered kind that lists the profile. */
				readonly kind: string;
		  }
		| undefined;
	/** Throws once the instance isn't the one anymore that the provider was opened for. */
	readonly assertCurrent?: (scope: WorkScope) => void;
}
export interface ProviderCallBroker {
	readonly broker: Pick<ProviderHttpBroker, "execute" | "stream">;
	close(): void;
}

export interface ProviderMetadataCall {
	readonly signal: AbortSignal;
	readonly origin: ProviderCallOrigin;
}

export interface PluginDraftProvider extends DraftProvider {
	/** The instance's process. Accounts that draft with one instance share it. */
	readonly process: SupervisedProcess;
	/** Closed, or its plugin was switched off: it takes no call anymore. */
	readonly over: boolean;
	/**
	 * Asks the provider for the model's facts. No draft and no message goes with it. An owner's
	 * server takes neither this nor a request for its models yet.
	 */
	probe(call: ProviderMetadataCall): Promise<ProbeResult>;
	/** One request, so a list that takes more than one page is refused. */
	listModels(call: ProviderMetadataCall): Promise<readonly ModelInfo[]>;
}

type Destination = EndpointClassification["resolution"]["destination"];
/** One tool call and the hub's own work for it. */
interface Call {
	readonly broker: ProviderCallBroker["broker"];
	readonly signal: AbortSignal;
	readonly stop: () => void;
	readonly work: Set<Promise<unknown>>;
	/** Answers the one request the plugin may make, then it is gone. */
	send:
		| ((params: unknown, context: PluginHostRequestContext) => Promise<HostFetchResult>)
		| undefined;
	/** The provider's answer to a draft, from its headers on. An error's stays out of here. */
	stream: ProviderHttpStream | undefined;
	/** The broker has the request and hasn't answered yet. */
	sending: boolean;
	/** The hub refused or lost something, so whatever the plugin makes of it doesn't count. */
	refused: boolean;
	/** The monotonic times at which a draft was asked for and last showed a sign of work. */
	askedAt: number;
	progressAt: number;
	/** The plugin still owes the call's result. */
	pending: boolean;
}
interface Checks {
	readonly assertCurrent: ProviderNativeCurrentnessFence;
	/** Checks everything anew; `disclose` then runs in the turn of the last check. */
	readonly checked: <T>(disclose: (destination: Destination) => T | Promise<T>) => Promise<T>;
	readonly progress: () => void;
}

const denied = (): PluginHostRefusal => new PluginHostRefusal("DENIED");
function keep<T>(call: Call, work: Promise<T>): Promise<T> {
	const settled = (): boolean => call.work.delete(work);
	call.work.add(work);
	void work.then(settled, settled);
	return work;
}

/** The open providers of each process, whose last one ends it. */
const users = new WeakMap<SupervisedProcess, number>();
/** Who made a call. The supervisor hands the call back with each host request of the plugin. */
const callers = new WeakMap<object, SupervisedDraftProvider>();

class SupervisedDraftProvider implements PluginDraftProvider {
	readonly target: ProviderConsentTarget;
	readonly model: string;
	readonly #profile: AiProfile;
	readonly #settings: AiProviderSettings;
	readonly #database: WorkDatabase;
	readonly #broker: ProviderHttpBroker;
	readonly #credential: RequestCredential | undefined;
	readonly #openCall: PluginDraftProviderOptions["openCall"];
	readonly #assertCurrent: PluginDraftProviderOptions["assertCurrent"];
	readonly process: SupervisedProcess;
	#call: Call | undefined;
	#idle: Promise<void> = Promise.resolve();
	#closing = false;
	#closed: Promise<void> | undefined;
	#using = true;

	constructor(
		options: PluginDraftProviderOptions,
		target: ProviderConsentTarget,
		profile: AiProfile,
		settings: AiProviderSettings,
		process: SupervisedProcess,
	) {
		const { database, broker, model, credential } = options;
		this.target = target;
		this.model = model;
		this.#profile = profile;
		this.#settings = settings;
		this.#database = database;
		this.#broker = broker;
		this.#credential =
			credential &&
			new RequestCredential(
				credential.vault,
				credential.reference,
				target.instanceId,
				credential.kind,
			);
		this.#openCall = options.openCall;
		this.#assertCurrent = options.assertCurrent;
		this.process = process;
		users.set(process, (users.get(process) ?? 0) + 1);
	}

	get over(): boolean {
		return this.#closing || this.process.revoked;
	}

	revalidate(scope: WorkScope): void {
		if (this.over) throw new DraftProviderError();
		this.#assertCurrent?.(scope);
		// A kind may renew its token for a request that is on its way. The broker checks it then.
		if (!this.#call?.sending) this.#credential?.assertCurrent(this.#database, scope);
	}

	/** One call at a time. Every failure without a reason of its own is UNAVAILABLE. */
	async #run<T>(
		operation: ProviderOperation,
		{ signal, origin }: ProviderMetadataCall,
		work: (call: Call) => Promise<T>,
	): Promise<T> {
		if (this.over || this.#call) throw new DraftProviderError();
		const controller = new AbortController();
		const { promise, resolve } = Promise.withResolvers<void>();
		const either = AbortSignal.any([signal, controller.signal]);
		let opened: ProviderCallBroker | undefined;
		try {
			assertProviderCallOrigin(this.#profile, operation, origin);
			opened = this.#openCall?.(operation, either);
		} catch {
			throw new DraftProviderError();
		}
		const over = (): void => {
			opened?.close();
			opened = undefined;
		};
		const call: Call = {
			broker: opened?.broker ?? this.#broker,
			signal: either,
			stop: () => controller.abort(),
			work: new Set(),
			send: undefined,
			stream: undefined,
			sending: false,
			refused: false,
			askedAt: Number.POSITIVE_INFINITY,
			progressAt: Number.POSITIVE_INFINITY,
			pending: false,
		};
		this.#call = call;
		this.#idle = promise;
		callers.set(call, this);
		try {
			const value = await work(call);
			// Not cut, so whoever counts the call sees it end before its signal does.
			over();
			return value;
		} catch (error) {
			const failure =
				error instanceof DraftProviderError
					? error
					: new DraftProviderError(
							error instanceof PluginSupervisorError && error.code === "CALL_TIMEOUT"
								? "TIMED_OUT"
								: "UNAVAILABLE",
						);
			// The plugin reports the end of its time like any other failure.
			throw failure.reason === "UNAVAILABLE" &&
				!call.signal.aborted &&
				draftTimeIsUp(call.askedAt, call.progressAt)
				? new DraftProviderError("TIMED_OUT")
				: failure;
		} finally {
			call.stop();
			// A plugin whose call was cut may still be at it. The next call gets a new process. While
			// another account's call may wait for this one, the supervisor ends the cut one by itself.
			if (call.pending && users.get(this.process) === 1) await this.process.stop();
			// A plugin that reads no more keeps the hub's last write to it open. Only its end closes it,
			// and until then no account gets a call through.
			const stuck = setTimeout(() => void this.process.stop().catch(() => {}), SETTLE_MS);
			while (call.work.size) await Promise.allSettled(call.work);
			clearTimeout(stuck);
			try {
				over();
			} finally {
				this.#call = undefined;
				resolve();
			}
		}
	}

	async #tool(
		call: Call,
		name: ProviderOperation,
		args: object,
		onProgress: () => void = () => {},
	): Promise<unknown> {
		call.pending = true;
		const result = await this.process.callTool(name, args, {
			signal: call.signal,
			...(name === "ai_draft_generate" ? {} : { timeoutMs: METADATA_MS }),
			invocation: call,
			onProgress,
		});
		call.pending = false;
		// Before the plugin's own reason: it can't tell a refusal by the hub from the provider's.
		if (call.refused || call.send) throw new DraftProviderError();
		return result;
	}

	/** The plugin's host/fetch. */
	async request(params: unknown, context: PluginHostRequestContext): Promise<HostFetchResult> {
		const call = this.#call;
		if (!call || context.invocation !== call) throw denied();
		const { send } = call;
		call.send = undefined;
		try {
			if (!send) throw denied();
			return await keep(call, send(params, context));
		} catch {
			call.refused = true;
			throw denied();
		}
	}

	generate(request: DraftRequest, host: DraftProviderCall): Promise<DraftOutcome> {
		const caller = { signal: host.signal, origin: host.origin ?? "auto-draft" };
		return this.#run("ai_draft_generate", caller, async (call) => {
			if (request.model !== this.model) throw new DraftProviderError();
			const assertCurrent = (): undefined => {
				call.signal.throwIfAborted();
				if (this.over) throw new DraftProviderError();
				if (this.#assertCurrent) this.#database.write(this.#assertCurrent);
				return host.assertCurrent();
			};
			const checked: Checks["checked"] = async (disclose) => {
				let destination: Destination;
				try {
					call.signal.throwIfAborted();
					({ destination } = await host.authorize());
					if (!this.#credential && destination !== "local") throw new DraftProviderError();
					assertCurrent();
				} catch (error) {
					call.stop();
					throw error;
				}
				return await disclose(destination);
			};
			const progress = (): void => {
				call.progressAt = performance.now();
				host.onProgress();
			};
			call.send = (params, context) =>
				this.#ask(call, request, { assertCurrent, checked, progress }, params, context);
			this.#credential?.renew();
			await checked(() => {});
			// Starts the process if none runs. The prompt only goes to a run that has answered.
			const { run } = await this.process.callToolWithRun(
				"ai_describe",
				{},
				{ signal: call.signal },
			);
			host.onProgress();
			const { model, system, prompt, contextIds } = request;
			const result = await checked(() => {
				if (!isCurrentSupervisedRun(run, this.process)) throw new DraftProviderError();
				call.askedAt = performance.now();
				call.progressAt = call.askedAt;
				return this.#tool(
					call,
					"ai_draft_generate",
					{ model, system, prompt, contextIds },
					progress,
				);
			});
			const outcome = readDraftResult(result, contextIds);
			// Only a good answer that reached the plugin whole can hold a draft. One by another model
			// goes out: the draft run counts what it cost before it refuses it.
			if (!call.stream) throw new DraftProviderError();
			await call.stream.completion;
			await checked(() => {});
			return outcome;
		});
	}

	/** Sends the plugin's request for a draft and streams the provider's answer back. */
	async #ask(
		call: Call,
		draft: DraftRequest,
		{ assertCurrent, checked, progress }: Checks,
		params: unknown,
		context: PluginHostRequestContext,
	): Promise<HostFetchResult> {
		const { endpoint } = this.target;
		const candidate = draftCandidate(params, endpoint);
		const settings = this.#settings;
		const authentication = this.#credential ? "provider-key" : "none";
		let refusal: HostFetchResult | undefined;
		let ended = false;
		// The bounded stream knows no fence and drops an answer that didn't come as a stream.
		const broker: ProviderHttpBroker = {
			...this.#broker,
			stream: (profile, sent, bound, key, owner, signal, sink) => {
				const opened = call.broker.stream(
					profile,
					sent,
					bound,
					key,
					owner,
					signal,
					sink,
					assertCurrent,
				);
				void opened.response.then(
					(answer) => {
						if (answer.streamId === undefined && answer.status >= 400) refusal = answer;
					},
					() => {},
				);
				return opened;
			},
		};
		const stream = await checked((expectedDestination) => {
			call.sending = true;
			this.#credential?.renew();
			return openBoundedProviderStream(
				broker,
				[
					this.#profile,
					candidate,
					{
						draft,
						settings,
						endpoint,
						...(settings.kind === "compatible" && { authentication }),
						expectedDestination,
					},
					this.#credential?.reference,
					this.#credential?.binding,
					call.signal,
				],
				(notification) =>
					keep(
						call,
						(async () => {
							if (notification.method !== "host/stream.chunk") throw denied();
							const { done, error } = notification.params;
							if (error !== undefined) {
								// The plugin can also end the stream itself, by answering before its end.
								if (!context.signal.aborted) call.refused = true;
								return context.notify(notification);
							}
							// Nothing goes out with a piece, so the provider's address isn't looked up again for it.
							try {
								assertCurrent();
							} catch (error) {
								call.stop();
								throw error;
							}
							ended = done;
							await context.notify(notification);
							progress();
						})(),
					),
				{ maxBytes: MAX_ANSWER_BYTES, timeoutMs: HOST_DRAFT_TOTAL_TIMEOUT_MS },
			);
		});
		context.onReport?.(() => stream.progress?.());
		addAbortListener(context.signal, () => {
			if (!ended) stream.cancel();
		});
		const completion = keep(call, stream.completion);
		let result: HostFetchResult;
		try {
			result = await stream.response;
			// A stream that was cut while a chunk was on its way can't tell the plugin anymore.
			completion.catch(() => {
				if (!call.refused && !context.signal.aborted) call.stop();
			});
		} catch (error) {
			if (!refusal) throw error;
			result = refusal;
		} finally {
			call.sending = false;
		}
		await checked(() => {});
		void keep(
			call,
			context.replyWritten.then(() => stream.start()),
		).catch(() => stream.cancel());
		if (result.status >= 200 && result.status < 300) call.stream = stream;
		return result;
	}

	async #metadata(
		operation: "ai_probe" | "ai_models_list",
		caller: ProviderMetadataCall,
	): Promise<unknown> {
		return this.#run(operation, caller, async (call) => {
			const profile = this.#profile;
			const credential = this.#credential;
			if (!credential || profile === "chat-completions-v1") throw new DraftProviderError();
			// Without a credential the answer is that, not that the provider can't be reached.
			credential.renew();
			this.#database.write((scope) => this.revalidate(scope));
			const input = operation === "ai_probe" ? { model: this.model } : {};
			call.send = (params) => {
				const binding =
					profile === "messages-api-v1"
						? {
								operation,
								call: beginMessagesMetadataCall(
									{
										operation,
										configuration: { profile, endpoint: "https://api.anthropic.com" },
										input,
									},
									call.signal,
								),
							}
						: {
								operation,
								configuration: { profile, endpoint: "https://api.openai.com/v1" },
								input,
							};
				return call.broker.execute(
					profile,
					metadataCandidate(params),
					binding,
					credential.reference,
					credential.binding,
					call.signal,
					() => {
						if (this.over) throw new DraftProviderError();
					},
				);
			};
			const result = await this.#tool(call, operation, input);
			return readProviderResult(checkToolResult(aiProviderV1, operation, result));
		});
	}
	async probe(call: ProviderMetadataCall): Promise<ProbeResult> {
		return (await this.#metadata("ai_probe", call)) as ProbeResult;
	}
	async listModels(call: ProviderMetadataCall): Promise<readonly ModelInfo[]> {
		return ((await this.#metadata("ai_models_list", call)) as { models: ModelInfo[] }).models;
	}

	close(): Promise<void> {
		this.#closing = true;
		this.#call?.stop();
		this.#closed ??= this.#end();
		return this.#closed;
	}
	async #end(): Promise<void> {
		await this.#idle;
		const others = (users.get(this.process) ?? 1) - (this.#using ? 1 : 0);
		this.#using = false;
		users.set(this.process, others);
		if (others > 0) return;
		const { cleanupFailures } = await this.process.retire();
		if (cleanupFailures === 0) return;
		// The next close waits again for what is left.
		this.#closed = undefined;
		throw new DraftProviderError();
	}
}

/**
 * Answers a host/fetch of an AI plugin: the one request its call may make, checked and sent by the
 * provider that made the call. A request from outside such a call is refused.
 */
export async function answerProviderFetch(
	params: unknown,
	context: PluginHostRequestContext,
): Promise<HostFetchResult> {
	const { invocation } = context;
	const caller =
		invocation !== null && typeof invocation === "object" ? callers.get(invocation) : undefined;
	if (!caller) throw denied();
	return caller.request(params, context);
}

/**
 * One model of one provider instance for one account, asked through its bundled plugin. The
 * plugin's process starts with the first call, and ends once the last provider of the instance is
 * closed. Drafts are held to the hub's request, its settings and the stored credential, whatever
 * kind that is. The plugin's host must pass its host/fetch on to `answerProviderFetch`.
 */
export function openPluginDraftProvider(options: PluginDraftProviderOptions): PluginDraftProvider {
	try {
		const { activation, manifest: raw } = options.plugin;
		const target = captureProviderConsentTarget(options.target);
		const checked = validateManifest(raw);
		if (
			!checked.ok ||
			checked.manifest.id !== activation.pluginId ||
			checked.manifest.kind !== "ai-provider" ||
			checked.manifest.credentials.mode !== "brokered" ||
			checked.manifest.egress.profile !== target.profileId ||
			!ModelId.safeParse(options.model).success
		)
			throw new DraftProviderError();
		const { profile } = checked.manifest.egress;
		const read = readPluginSettings(profile, target.endpoint, options.model, options.settings);
		if (!read || (!options.credential && read.settings.kind !== "compatible"))
			throw new DraftProviderError();
		return new SupervisedDraftProvider(
			options,
			target,
			profile,
			read.settings,
			activation.instance(target.instanceId, { config: read.config }),
		);
	} catch {
		throw new DraftProviderError();
	}
}

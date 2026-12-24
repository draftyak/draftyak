import { addAbortListener } from "node:events";
import {
	type HostErrorCode,
	type HostFetchParams,
	type HostFetchResult,
	type HostMethod,
	type HostMethods,
	parseHostParams,
} from "@draftyak/protocol/host-channel";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import type { CredentialBinding } from "../../credentials/vault.ts";
import {
	isCurrentSupervisedHostRequest,
	type PluginHostHandler,
	PluginHostRefusal,
	type PluginHostRequestContext,
	type SupervisedProcess,
} from "../supervisor/index.ts";
import { failAiRequestCapture } from "./ai/index.ts";
import {
	createNativeKvMemory,
	type NativeKvMemory,
	NativeKvMemoryError,
} from "./channel/native-kv-memory.ts";
import type { ChannelHostFetch } from "./host-fetch.ts";
import type { ProviderHttpBroker } from "./provider-http.ts";

/** What the hub fixed for one AI call before the plugin ran; nothing in it comes from the plugin. */
export interface ProviderHostCall {
	readonly profile: AiProfile;
	readonly binding: unknown;
	readonly reference?: string;
	readonly credential?: CredentialBinding;
	/** Only for a messages metadata call: the signal it began with, as the broker accepts no other. */
	readonly metadataSignal?: AbortSignal;
}

export interface PluginHostHandlerOptions {
	/** The supervisor's handle of the calling instance: only a live request of it is answered. */
	readonly processFor: (context: PluginHostRequestContext) => SupervisedProcess | undefined;
	readonly channelFetch: ChannelHostFetch;
	readonly provider: Pick<ProviderHttpBroker, "execute" | "stream">;
	/** The hub's AI call behind this request. Asked once per request; undefined refuses it. */
	readonly providerCallFor: (context: PluginHostRequestContext) => ProviderHostCall | undefined;
	/** Syncs a channel instance's account and settles when that is over. A rejection is dropped. */
	readonly onChanged: (instanceId: string) => Promise<void>;
}

export type HostLogLevel = HostMethods["host/log"]["params"]["level"];

export interface PluginHostService extends PluginHostHandler {
	/** Messages this process logged, by level. Their text is never kept. */
	logCounts(process: SupervisedProcess): Readonly<Record<HostLogLevel, number>>;
}

/** Kept per process handle: apart for each instance, and gone with its generation. */
interface InstanceState {
	readonly memory: NativeKvMemory;
	readonly logged: Record<HostLogLevel, number>;
}

interface Caller {
	readonly context: PluginHostRequestContext;
	readonly process: SupervisedProcess;
	readonly state: InstanceState;
	/** False once the request, its call or its process ended. */
	readonly current: () => boolean;
}

type Answers = {
	readonly [M in HostMethod]: (
		params: HostMethods[M]["params"],
		caller: Caller,
	) => HostMethods[M]["result"] | Promise<HostMethods[M]["result"]>;
};

const NOTHING_LOGGED = { debug: 0, info: 0, warn: 0, error: 0 } as const;

function refuse(code: HostErrorCode): never {
	throw new PluginHostRefusal(code);
}

function unsupported(): never {
	return refuse("UNSUPPORTED");
}

/** Answers the host requests of started plugins; the supervisor calls it once per request. */
export function createPluginHostHandler(options: PluginHostHandlerOptions): PluginHostService {
	const { processFor, channelFetch, provider, providerCallFor, onChanged } = options;
	const states = new WeakMap<SupervisedProcess, InstanceState>();
	/** Instances whose sync runs now, and whether another change was reported meanwhile. */
	const syncs = new Map<string, boolean>();

	function stateOf(process: SupervisedProcess): InstanceState {
		const known = states.get(process);
		if (known !== undefined) return known;
		const state = { memory: createNativeKvMemory(), logged: { ...NOTHING_LOGGED } };
		states.set(process, state);
		addAbortListener(process.signal, () => state.memory.close());
		return state;
	}

	/** One sync at a time for an instance; all changes reported during it share one more. */
	async function sync(instanceId: string): Promise<void> {
		if (syncs.has(instanceId)) {
			syncs.set(instanceId, true);
			return;
		}
		do {
			syncs.set(instanceId, false);
			await Promise.try(onChanged, instanceId).catch(() => undefined);
		} while (syncs.get(instanceId));
		syncs.delete(instanceId);
	}

	async function providerFetch(
		params: HostFetchParams,
		{ context, current }: Caller,
	): Promise<HostFetchResult> {
		const { method, url, headers, body } = params;
		const call = providerCallFor(context);
		if (
			call === undefined ||
			params.sendTicket !== undefined ||
			params.saveAs !== undefined ||
			(body !== undefined && "ref" in body)
		)
			refuse("DENIED");
		const { binding } = call;
		const fence = (): undefined => {
			if (!current()) refuse("DENIED");
		};
		const end = new AbortController();
		// A metadata call has a signal of its own, so closing that call is what stops its request.
		const ended = addAbortListener(context.signal, () => {
			end.abort();
			failAiRequestCapture(binding);
		});
		const request = [
			call.profile,
			{ method, url, headers, body: Buffer.from(body?.base64 ?? "", "base64url") },
			binding,
			call.reference,
			call.credential,
			call.metadataSignal ?? end.signal,
		] as const;
		if (params.stream !== true) {
			try {
				return await provider.execute(...request, fence);
			} finally {
				ended[Symbol.dispose]();
			}
		}
		const stream = provider.stream(
			...request,
			async (notification) => {
				// Writing the done chunk ends the context, which is not a broken stream.
				if (notification.method === "host/stream.chunk" && notification.params.done)
					ended[Symbol.dispose]();
				await context.notify(notification);
			},
			fence,
		);
		void context.replyWritten.then(
			() => stream.start(),
			() => stream.cancel(),
		);
		return stream.response;
	}

	const answers: Answers = {
		"host/fetch": (params, caller) =>
			caller.context.kind === "channel"
				? channelFetch(params, caller.context)
				: providerFetch(params, caller),
		// The hub has no WebSocket transport yet, so no socket can be opened, used or closed.
		"host/ws.open": unsupported,
		"host/ws.send": unsupported,
		"host/ws.close": unsupported,
		"host/kv.get": ({ key }, { process, state }) => ({ value: state.memory.get(process, key) }),
		"host/kv.set": ({ key, value }, { process, state }) => {
			try {
				state.memory.set(process, key, value);
			} catch (error) {
				const full =
					error instanceof NativeKvMemoryError && error.code === "CHANNEL_KV_MEMORY_LIMIT";
				refuse(full ? "TOO_LARGE" : "DENIED");
			}
			return null;
		},
		"host/kv.delete": ({ key }, { process, state }) => {
			state.memory.delete(process, key);
			return null;
		},
		"host/changed": (_params, { context }) => {
			if (context.kind !== "channel") refuse("UNSUPPORTED");
			// Not awaited: the sync it starts waits for the very call that sent this request.
			void sync(context.instanceId);
			return null;
		},
		"host/log": ({ level }, { state }) => {
			state.logged[level]++;
			return null;
		},
		"host/progress": () => null,
	};

	return Object.freeze<PluginHostService>({
		async request(method, params, context) {
			const process = processFor(context);
			const current = (): boolean =>
				isCurrentSupervisedHostRequest(context, process, context.invocation);
			if (process === undefined || !current()) refuse("DENIED");
			if (context.kind !== "channel" && context.kind !== "ai-provider") refuse("DENIED");
			if (!Object.hasOwn(answers, method)) refuse("UNSUPPORTED");
			let checked: typeof params;
			try {
				checked = parseHostParams(method, params);
			} catch {
				refuse("BAD_REQUEST");
			}
			return answers[method](checked, { context, process, state: stateOf(process), current });
		},
		logCounts: (process) => ({ ...(states.get(process)?.logged ?? NOTHING_LOGGED) }),
	});
}

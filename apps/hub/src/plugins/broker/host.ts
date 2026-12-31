import { addAbortListener } from "node:events";
import {
	type HostErrorCode,
	type HostFetchParams,
	type HostFetchResult,
	type HostMethod,
	type HostMethods,
	parseHostParams,
} from "@draftyak/protocol/host-channel";
import type { TimerClock } from "../../kernel/clock.ts";
import {
	isCurrentSupervisedHostRequest,
	type PluginHostHandler,
	PluginHostRefusal,
	type PluginHostRequestContext,
	type SupervisedProcess,
} from "../supervisor/index.ts";
import {
	createNativeKvMemory,
	type NativeKvMemory,
	NativeKvMemoryError,
} from "./channel/native-kv-memory.ts";
import type { ChannelHostFetch } from "./host-fetch.ts";

export interface PluginHostHandlerOptions {
	/** The supervisor's handle of the calling instance: only a live request of it is answered. */
	readonly processFor: (context: PluginHostRequestContext) => SupervisedProcess | undefined;
	readonly channelFetch: ChannelHostFetch;
	/** The one way of an AI plugin's request: the provider that made the call checks and sends it. */
	readonly providerFetch: (
		params: HostFetchParams,
		context: PluginHostRequestContext,
	) => Promise<HostFetchResult>;
	/** Syncs a channel instance's account and settles when that is over. A rejection is dropped. */
	readonly onChanged: (instanceId: string) => Promise<void>;
	readonly clock: TimerClock;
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
}

type Answers = {
	readonly [M in HostMethod]: (
		params: HostMethods[M]["params"],
		caller: Caller,
	) => HostMethods[M]["result"] | Promise<HostMethods[M]["result"]>;
};

const NOTHING_LOGGED = { debug: 0, info: 0, warn: 0, error: 0 } as const;
/** The least time from the end of an instance's sync to its next one. */
const SYNC_PAUSE_MS = 2_000;

function refuse(code: HostErrorCode): never {
	throw new PluginHostRefusal(code);
}

function unsupported(): never {
	return refuse("UNSUPPORTED");
}

/** Answers the host requests of started plugins; the supervisor calls it once per request. */
export function createPluginHostHandler(options: PluginHostHandlerOptions): PluginHostService {
	const { processFor, channelFetch, providerFetch, onChanged, clock } = options;
	const states = new WeakMap<SupervisedProcess, InstanceState>();
	/** Instances in a sync or the pause after it, with the process that reported a change since. */
	const syncs = new Map<string, SupervisedProcess | undefined>();

	function stateOf(process: SupervisedProcess): InstanceState {
		const known = states.get(process);
		if (known !== undefined) return known;
		const state = { memory: createNativeKvMemory(), logged: { ...NOTHING_LOGGED } };
		states.set(process, state);
		addAbortListener(process.signal, () => state.memory.close());
		return state;
	}

	/** One sync at a time for an instance, then a pause; changes reported meanwhile share one more. */
	async function sync(process: SupervisedProcess): Promise<void> {
		const { instanceId } = process;
		if (syncs.has(instanceId)) {
			syncs.set(instanceId, process);
			return;
		}
		let reporter: SupervisedProcess | undefined = process;
		while (reporter !== undefined) {
			syncs.set(instanceId, undefined);
			await Promise.try(onChanged, instanceId).catch(() => undefined);
			// Rejects, and so ends early, when the reporter's handle is revoked.
			await clock.after(SYNC_PAUSE_MS, reporter.signal).catch(() => undefined);
			reporter = syncs.get(instanceId);
		}
		syncs.delete(instanceId);
	}

	const answers: Answers = {
		"host/fetch": (params, { context }) =>
			context.kind === "channel" ? channelFetch(params, context) : providerFetch(params, context),
		// The hub has no WebSocket transport yet, so no socket can be opened, used or closed. With one,
		// PROFILE_HOSTS has to name its hosts too: the owner's plugin list shows them.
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
		"host/changed": (_params, { context, process }) => {
			if (context.kind !== "channel") refuse("UNSUPPORTED");
			// Not awaited: the sync it starts waits for the very call that sent this request.
			void sync(process);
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
			if (
				process === undefined ||
				!isCurrentSupervisedHostRequest(context, process, context.invocation)
			)
				refuse("DENIED");
			if (context.kind !== "channel" && context.kind !== "ai-provider") refuse("DENIED");
			if (!Object.hasOwn(answers, method)) refuse("UNSUPPORTED");
			let checked: typeof params;
			try {
				checked = parseHostParams(method, params);
			} catch {
				refuse("BAD_REQUEST");
			}
			return answers[method](checked, { context, process, state: stateOf(process) });
		},
		logCounts: (process) => ({ ...(states.get(process)?.logged ?? NOTHING_LOGGED) }),
	});
}

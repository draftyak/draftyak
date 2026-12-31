type Awaitable<Value> = Value | PromiseLike<Value>;

/**
 * Ends what a kind still holds for an instance, and answers with a notice for the owner if something
 * is left. It does so at every call, not only the first time, because the hub keeps a notice only
 * while it runs. Once the signal aborts nobody waits any more: an answer given then still counts,
 * unless the hub is closing.
 */
export type BeforeRemoveHandler<Instance = unknown> = (
	instance: Instance,
	signal?: AbortSignal,
) => Awaitable<string | undefined>;

export interface BeforeRemoveOptions {
	/** Handed to every callback. */
	readonly signal?: AbortSignal;
	/** Gets each notice as it comes: also beside a failure, and after `signal` has aborted. */
	readonly onNotice?: (notice: string) => void;
}

export type InstanceHostsProvider<Instance = unknown> = (
	instance: Instance,
) => Awaitable<readonly string[]>;

export interface LifecycleFailure {
	readonly kind: string | null;
	readonly code: "callback-rejected" | "invalid-result" | "registrations-changed";
}

/** Callback failures carry no original exception or provider response. */
export class InstanceLifecycleError extends Error {
	readonly failures: readonly LifecycleFailure[];
	readonly notices: readonly string[];

	constructor(failures: readonly LifecycleFailure[], notices: readonly string[] = []) {
		super("Instance lifecycle hooks failed");
		this.name = "InstanceLifecycleError";
		this.failures = Object.freeze(failures.map((failure) => Object.freeze({ ...failure })));
		this.notices = Object.freeze([...notices]);
		Object.freeze(this);
	}
}

export interface InstanceDestinationData {
	readonly pluginEgress: readonly string[];
	readonly instanceHosts: readonly string[];
}

export interface InstanceLifecycleRegistry<Instance = unknown> {
	readonly registerBeforeRemove: (
		kind: string,
		handler: BeforeRemoveHandler<Instance>,
	) => () => void;
	readonly registerInstanceHosts: (
		kind: string,
		hostsFor: InstanceHostsProvider<Instance>,
	) => () => void;
	readonly beforeRemove: (
		instance: Instance,
		options?: BeforeRemoveOptions,
	) => Promise<readonly string[]>;
	readonly destinationData: (
		instance: Instance,
		pluginEgress: readonly string[],
	) => Promise<InstanceDestinationData>;
}

/** The registering half of one registry, for code that may add callbacks but never run them. */
export interface InstanceLifecycleRegistrar<Instance = unknown> {
	/**
	 * Adds what a module does before an instance goes. It is asked about every instance, also one of
	 * another kind. It decides by its own rows for the id and the credential they name, never by the
	 * hub's lookup, which can't tell while the plugins aren't open. If the module itself can't tell,
	 * it throws, and nothing is deleted.
	 *
	 * From the first call for an id on, the module ends a sign-in or a renewal that is under way for
	 * it and stores no more credentials for it, since the vault takes one for an id without an
	 * instance. A second call can come while the first still runs, and answers once both are done.
	 *
	 * What the module still has to end stands in its own rows, from before it asks the provider until
	 * that is confirmed or the instance is gone. Until then it gives its notice at every call, also
	 * after a restart. The owner gets it once.
	 */
	registerBeforeRemove(kind: string, handler: BeforeRemoveHandler<Instance>): void;
	registerInstanceHosts(kind: string, hostsFor: InstanceHostsProvider<Instance>): void;
}

interface Registration<Instance, Value> {
	readonly kind: string;
	readonly callback: (instance: Instance, signal?: AbortSignal) => Awaitable<Value>;
}

/** A version changes with every registration and with each one that is taken back. */
interface Scope<Instance> {
	readonly beforeHandlers: Set<Registration<Instance, string | undefined>>;
	readonly hostProviders: Set<Registration<Instance, readonly string[]>>;
	beforeVersion: object;
	hostsVersion: object;
}

const createScope = <Instance>(): Scope<Instance> => ({
	beforeHandlers: new Set(),
	hostProviders: new Set(),
	beforeVersion: {},
	hostsVersion: {},
});

// What the module-level operations below register. Every registry asks it in the same round as its
// own callbacks.
const shared = createScope<unknown>();

interface NoticeOutcome {
	readonly notice?: string;
	readonly failure?: LifecycleFailure;
}

interface HostsOutcome {
	readonly hosts?: readonly string[];
	readonly failure?: LifecycleFailure;
}

function register<Instance, Value>(
	registrations: Set<Registration<Instance, Value>>,
	kind: string,
	callback: Registration<Instance, Value>["callback"],
	changed: () => void,
): () => void {
	if (typeof kind !== "string" || kind.length === 0) {
		throw new TypeError("Credential kind must be a nonempty string");
	}
	if (typeof callback !== "function") {
		throw new TypeError("Lifecycle callback must be a function");
	}
	const registration = { kind, callback };
	registrations.add(registration);
	changed();
	return () => {
		if (registrations.delete(registration)) changed();
	};
}

function copyHosts(value: unknown): readonly string[] | undefined {
	try {
		if (!Array.isArray(value)) return undefined;
		const length = value.length;
		if (!Number.isSafeInteger(length) || length < 0 || length > 0xffff_ffff) return undefined;
		const hosts: string[] = [];
		for (let index = 0; index < length; index += 1) {
			if (!Object.hasOwn(value, index)) return undefined;
			const host: unknown = value[index];
			if (typeof host !== "string" || host.length === 0) return undefined;
			hosts.push(host);
		}
		return Object.freeze(hosts);
	} catch {
		return undefined;
	}
}

async function settleNotice<Instance>(
	{ kind, callback }: Registration<Instance, string | undefined>,
	instance: Instance,
	{ signal, onNotice }: BeforeRemoveOptions,
): Promise<NoticeOutcome> {
	try {
		const notice = await callback(instance, signal);
		if (notice === undefined) return {};
		if (typeof notice !== "string" || notice.length === 0)
			return { failure: { kind, code: "invalid-result" } };
		onNotice?.(notice);
		return { notice };
	} catch {
		return { failure: { kind, code: "callback-rejected" } };
	}
}

async function settleHosts<Instance>(
	{ kind, callback }: Registration<Instance, readonly string[]>,
	instance: Instance,
): Promise<HostsOutcome> {
	try {
		const returned = callback(instance);
		let directArray: boolean;
		try {
			directArray = Array.isArray(returned);
		} catch {
			return { failure: { kind, code: "invalid-result" } };
		}
		// Copy direct results before invoking a later provider; async results are
		// copied on settlement, independently of any other pending providers.
		const hosts = copyHosts(directArray ? returned : await returned);
		return hosts === undefined ? { failure: { kind, code: "invalid-result" } } : { hosts };
	} catch {
		return { failure: { kind, code: "callback-rejected" } };
	}
}

/**
 * An internal callback scope. Instances are forwarded unchanged, never created,
 * authenticated, frozen or interpreted here. Completion is not removal authority;
 * callers retain their native authorization, currentness and lifetime checks.
 */
export function createInstanceLifecycleRegistry<
	Instance = unknown,
>(): InstanceLifecycleRegistry<Instance> {
	const own = createScope<Instance>();
	return registryOf(own, [shared, own]);
}

/** Registers with one scope and asks all of them. */
function registryOf<Instance>(
	own: Scope<Instance>,
	scopes: readonly Scope<Instance>[],
): InstanceLifecycleRegistry<Instance> {
	const registerBeforeRemove = (kind: string, handler: BeforeRemoveHandler<Instance>) =>
		register(own.beforeHandlers, kind, handler, () => {
			own.beforeVersion = {};
		});

	const registerInstanceHosts = (kind: string, hostsFor: InstanceHostsProvider<Instance>) =>
		register(own.hostProviders, kind, hostsFor, () => {
			own.hostsVersion = {};
		});

	const beforeRemove = async (
		instance: Instance,
		options: BeforeRemoveOptions = {},
	): Promise<readonly string[]> => {
		const versions = scopes.map((scope) => scope.beforeVersion);
		const snapshot = scopes.flatMap((scope) => [...scope.beforeHandlers]);
		// Each job settles its own exception; one failure cannot shorten the barrier.
		const outcomes = await Promise.all(
			snapshot.map((entry) => settleNotice(entry, instance, options)),
		);
		const notices: string[] = [];
		const failures: LifecycleFailure[] = [];
		for (const outcome of outcomes) {
			if (outcome.notice !== undefined) notices.push(outcome.notice);
			if (outcome.failure !== undefined) failures.push(outcome.failure);
		}
		if (scopes.some((scope, index) => scope.beforeVersion !== versions[index])) {
			failures.push({ kind: null, code: "registrations-changed" });
		}
		if (failures.length > 0) throw new InstanceLifecycleError(failures, notices);
		return Object.freeze(notices);
	};

	const destinationData = async (
		instance: Instance,
		pluginEgress: readonly string[],
	): Promise<InstanceDestinationData> => {
		const pluginHosts = copyHosts(pluginEgress);
		if (pluginHosts === undefined) {
			throw new TypeError("Plugin egress hosts must be nonempty strings");
		}
		const versions = scopes.map((scope) => scope.hostsVersion);
		const snapshot = scopes.flatMap((scope) => [...scope.hostProviders]);
		const outcomes = await Promise.all(snapshot.map((entry) => settleHosts(entry, instance)));
		const instanceHosts: string[] = [];
		const failures: LifecycleFailure[] = [];
		for (const outcome of outcomes) {
			if (outcome.hosts !== undefined) {
				for (const host of outcome.hosts) instanceHosts.push(host);
			}
			if (outcome.failure !== undefined) failures.push(outcome.failure);
		}
		if (scopes.some((scope, index) => scope.hostsVersion !== versions[index])) {
			failures.push({ kind: null, code: "registrations-changed" });
		}
		if (failures.length > 0) throw new InstanceLifecycleError(failures);
		// These are destination data, not an accepted projection or network grant.
		return Object.freeze({
			pluginEgress: pluginHosts,
			instanceHosts: Object.freeze(instanceHosts),
		});
	};

	return Object.freeze({
		registerBeforeRemove,
		registerInstanceHosts,
		beforeRemove,
		destinationData,
	});
}

// All module-level operations share this scope and consistently accept unknown data.
const registry = registryOf(shared, [shared]);
export const registerBeforeRemove: InstanceLifecycleRegistry<unknown>["registerBeforeRemove"] =
	registry.registerBeforeRemove;
export const registerInstanceHosts: InstanceLifecycleRegistry<unknown>["registerInstanceHosts"] =
	registry.registerInstanceHosts;
export const beforeRemove: InstanceLifecycleRegistry<unknown>["beforeRemove"] =
	registry.beforeRemove;
export const destinationData: InstanceLifecycleRegistry<unknown>["destinationData"] =
	registry.destinationData;

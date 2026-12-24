import type { Ulid } from "@draftyak/protocol/scalars";
import type { NativeAccounts } from "../../accounts/records.ts";
import type { CredentialKindRegistry } from "../../credentials/registry.ts";
import type { CredentialVault } from "../../credentials/vault.ts";
import type { WorkDatabase, WorkScope } from "../../jobs/database.ts";
import type { HubCallHandle, HubComposed } from "../../kernel/composition.ts";
import { PluginActivationError } from "../../kernel/plugin-runtime-errors.ts";
import type { PluginActivations } from "../../plugins/activation/service.ts";
import {
	type AiProviderSettings,
	builtinRegistrations,
	MESSAGES_FALLBACK_MODELS,
} from "../../plugins/broker/ai/index.ts";
import type { EgressPolicy } from "../../plugins/broker/network/index.ts";
import type { ProviderHttpBroker } from "../../plugins/broker/provider-http.ts";
import { createProductionProviderBroker } from "../../plugins/broker/provider-production.ts";
import type { BundledPluginId } from "../../plugins/installer/index.ts";
import type { PluginRegistry } from "../../plugins/registry/index.ts";
import type {
	PluginHostRequestContext,
	SupervisedProcess,
} from "../../plugins/supervisor/index.ts";
import {
	captureProviderConsentTarget,
	type NativeProviderConsent,
	type ProviderConsentTarget,
} from "../../policy/consent.ts";
import {
	AiInstanceError,
	type AiInstanceErrorCode,
	aiInstanceDestination,
} from "../instances/configuration.ts";
import type { InstanceLifecycleRegistry } from "../instances/lifecycle.ts";
import type { AiInstances, DraftingAiInstance } from "../instances/store.ts";
import type { DraftProvider } from "../provider.ts";
import {
	openPluginDraftProvider,
	type PluginDraftProvider,
	type PluginDraftProviderOptions,
} from "./plugin-draft.ts";
import { readPluginSettings } from "./plugin-settings.ts";

export type AiProviderRefusal =
	| AiInstanceErrorCode
	| "AI_PROVIDER_ACCOUNT_REFUSED"
	| "AI_PROVIDER_CONSENT_MISSING"
	| "AI_PROVIDER_PLUGIN_OFF"
	| "AI_PROVIDER_UNSUPPORTED"
	| "AI_PROVIDER_UNAVAILABLE";
/** Why an account gets no provider for an instance. Nothing else goes with it. */
export class AiProviderRefusedError extends Error {
	readonly code: AiProviderRefusal;
	constructor(code: AiProviderRefusal = "AI_PROVIDER_UNAVAILABLE") {
		super("AI provider refused");
		this.name = "AiProviderRefusedError";
		this.code = code;
	}
}
function refuse(code?: AiProviderRefusal): never {
	throw new AiProviderRefusedError(code);
}

export interface AiProviderPoolOptions {
	readonly database: WorkDatabase;
	/** The hub's owner, whose accounts and instances these are; null before there is one. */
	readonly owner: () => string | null;
	readonly accounts: Pick<NativeAccounts, "getInTransaction">;
	readonly instances: Pick<AiInstances, "forDrafting">;
	/** Its removals wait until the instance has no provider left. */
	readonly lifecycle: Pick<InstanceLifecycleRegistry<Ulid>, "registerBeforeRemove">;
	readonly consent: Pick<NativeProviderConsent, "stands">;
	/** The session's plugins. Their host must pass an AI plugin's host/fetch to its provider. */
	readonly plugins: () => Promise<{
		readonly registry: Pick<PluginRegistry, "get">;
		readonly activations: Pick<PluginActivations, "start">;
	}>;
	/** Stays the caller's, who ends it after the pool. */
	readonly vault: CredentialVault;
	readonly networkPolicy: EgressPolicy;
	readonly credentialKinds?: CredentialKindRegistry | undefined;
	/** The optional module's, for the profiles that it adds to the hub's own. */
	readonly composed?:
		| Pick<HubComposed, "registry" | "wrap" | "beginCall" | "closeCall">
		| undefined;
}

export interface AiProviderPool {
	/**
	 * The live provider of an instance for one account: the same one while neither changes. It refuses
	 * with an AiProviderRefusedError and never takes another instance instead.
	 */
	provider(accountId: string, instanceId: string): Promise<DraftProvider>;
	/** After the owner withdrew an account's consent: ends its provider and waits for that. */
	withdrawn(accountId: string, instanceId: string): Promise<void>;
	/** For the plugins' `switchedOff`: ends what the plugin serves. The next provider waits for it. */
	switchedOff(plugin: { readonly pluginId: string }): void;
	/** For the plugin host: the process that serves an instance. */
	processFor(context: Pick<PluginHostRequestContext, "instanceId">): SupervisedProcess | undefined;
	/** Ends every provider and takes no further request. */
	close(): Promise<void>;
}

/** What an instance was when its providers were opened. */
interface Served {
	readonly pluginId: string;
	readonly configurationRevision: number;
	readonly credentialRef: string | null;
	/** By account. */
	readonly providers: Map<string, PluginDraftProvider>;
}
interface Wanted {
	readonly instance: DraftingAiInstance;
	readonly target: ProviderConsentTarget;
}

const PROVIDERS: Readonly<Record<string, ProviderConsentTarget["provider"]>> = {
	email: "gmail",
	chat: "slack",
};
const ignore = (): void => {};
const sameAs = (
	{ configurationRevision, credentialRef }: Omit<Served, "providers" | "pluginId">,
	now: Pick<DraftingAiInstance, "configurationRevision" | "credentialRef">,
): boolean =>
	configurationRevision === now.configurationRevision && credentialRef === now.credentialRef;

/**
 * A hosted instance's settings, with its plugin's own defaults for what the owner left open. Any that
 * the plugin can't take are refused here, before a draft depends on them.
 */
function hostedSettings({ model, profile, settings }: DraftingAiInstance): AiProviderSettings {
	const messages = profile === "messages-api-v1";
	const taken = messages ? ["effort", "maxTokens"] : ["effort"];
	if (!Object.keys(settings).every((name) => taken.includes(name)))
		return refuse("AI_INSTANCE_INVALID");
	const read = readPluginSettings(
		profile,
		model,
		messages
			? {
					kind: "messages",
					effort: "medium",
					maxTokens: 16_000,
					...settings,
					stream: "omit",
					fallback: MESSAGES_FALLBACK_MODELS.has(model),
				}
			: { kind: "responses", ...settings },
	);
	return read?.settings ?? refuse("AI_INSTANCE_INVALID");
}

class Pool implements AiProviderPool {
	readonly #options: AiProviderPoolOptions;
	readonly #broker: ProviderHttpBroker;
	readonly #served = new Map<string, Served>();
	/** One change of an instance's providers at a time. */
	readonly #queues = new Map<string, Promise<void>>();
	/** The module's handle of the call whose request the broker is taking right now. */
	#calling: HubCallHandle | undefined;
	#closing = false;
	#closed: Promise<void> | undefined;

	constructor(options: AiProviderPoolOptions) {
		const { composed, credentialKinds, vault, networkPolicy, lifecycle } = options;
		this.#options = options;
		this.#broker = createProductionProviderBroker({
			vault,
			networkPolicy,
			...(credentialKinds && { credentialKinds }),
			...(composed && { registry: composed.registry, wrap: composed.wrap }),
			currentCall: () => this.#calling,
		});
		lifecycle.registerBeforeRemove("ai-provider", async (id) => {
			await this.#queued(id, () => this.#end(id));
			return undefined;
		});
	}

	async provider(accountId: string, instanceId: string): Promise<DraftProvider> {
		try {
			return await this.#queued(instanceId, () => this.#open(accountId, instanceId));
		} catch (error) {
			if (error instanceof AiProviderRefusedError) throw error;
			if (error instanceof AiInstanceError) return refuse(error.code);
			if (error instanceof PluginActivationError && error.code === "inactive")
				return refuse("AI_PROVIDER_PLUGIN_OFF");
			return refuse();
		}
	}

	async #open(accountId: string, instanceId: string): Promise<DraftProvider> {
		const { instance, target } = this.#wanted(accountId, instanceId);
		const { pluginId, model, credential, configurationRevision, credentialRef } = instance;
		let served = this.#served.get(instanceId);
		// All accounts share the instance's process, which has one configuration.
		if (served && !sameAs(served, instance)) {
			await this.#end(instanceId);
			served = undefined;
		}
		const open = served?.providers.get(accountId);
		if (open && !open.over) return open;
		// Whoever used it can have closed it, or its plugin was switched off.
		await open?.close();
		if (instance.format !== null) return refuse("AI_PROVIDER_UNSUPPORTED");
		if (!credential) return refuse("AI_INSTANCE_CREDENTIAL_MISSING");
		const { registry, activations } = await this.#options.plugins();
		const activation = await activations.start(pluginId as BundledPluginId);
		const record = registry.get(pluginId as BundledPluginId);
		// That took a while: the owner can have changed the instance, its consent or the plugin.
		const now = this.#wanted(accountId, instanceId);
		if (!sameAs(instance, now.instance)) return refuse("AI_INSTANCE_STALE");
		if (!record || String(record.generation) !== activation.generation) return refuse();
		const { database, vault } = this.#options;
		const openCall = this.#openCall(instance);
		const provider = openPluginDraftProvider({
			plugin: { activation, manifest: record.installed.manifest },
			database,
			broker: this.#broker,
			target,
			model,
			settings: hostedSettings(instance),
			credential: { vault, reference: credential.reference, kind: credential.binding.kind },
			assertCurrent: (scope) => {
				const found = this.#instance(scope, instance.ownerUserId, instanceId);
				if (!sameAs(instance, found)) refuse("AI_INSTANCE_STALE");
			},
			...(openCall && { openCall }),
		});
		served ??= { pluginId, configurationRevision, credentialRef, providers: new Map() };
		served.providers.set(accountId, provider);
		this.#served.set(instanceId, served);
		return provider;
	}

	#instance(scope: WorkScope, owner: string, instanceId: string): DraftingAiInstance {
		const { database, instances } = this.#options;
		return instances.forDrafting(database.sql(scope), owner, instanceId);
	}

	/** The instance as it is now, for an account whose owner lets its messages go there. */
	#wanted(accountId: string, instanceId: string): Wanted {
		if (this.#closing) return refuse();
		const { accounts, consent, database, owner } = this.#options;
		const user = owner() ?? refuse();
		return database.write((scope) => {
			const instance = this.#instance(scope, user, instanceId);
			const found = accounts.getInTransaction(database.sql(scope), user, accountId);
			const provider = found && PROVIDERS[found.account.channel];
			if (!provider || found.account.status !== "active")
				return refuse("AI_PROVIDER_ACCOUNT_REFUSED");
			const target = captureProviderConsentTarget({
				accountId,
				instanceId,
				profileId: instance.profile,
				provider,
				providerName: instance.providerName,
				endpoint: instance.endpoint,
				training: instance.training,
			});
			// Only a lookup can place a name, so that one counts as the cloud here.
			if (!consent.stands(scope, user, target, aiInstanceDestination(instance) ?? "cloud"))
				return refuse("AI_PROVIDER_CONSENT_MISSING");
			return { instance, target };
		});
	}

	/** A profile of the module's goes through its calls; the hub's own need none. */
	#openCall({ id, profile }: DraftingAiInstance): PluginDraftProviderOptions["openCall"] {
		const { composed } = this.#options;
		if (!composed || builtinRegistrations.some((own) => own.profile === profile)) return undefined;
		return (operation, signal) => {
			const call = composed.beginCall({ instance: id as Ulid, operation, signal });
			const during = <T>(request: () => T): T => {
				this.#calling = call;
				try {
					return request();
				} finally {
					this.#calling = undefined;
				}
			};
			return {
				broker: {
					execute: (...request) => during(() => this.#broker.execute(...request)),
					stream: (...request) => during(() => this.#broker.stream(...request)),
				},
				close: () => composed.closeCall(call),
			};
		};
	}

	#queued<T>(instanceId: string, work: () => Promise<T>): Promise<T> {
		const running = (this.#queues.get(instanceId) ?? Promise.resolve()).then(work);
		const settled = running.then(ignore, ignore);
		this.#queues.set(instanceId, settled);
		void settled.then(() => {
			if (this.#queues.get(instanceId) === settled) this.#queues.delete(instanceId);
		});
		return running;
	}

	/** Closes them together, since each stops its own call at once. One that fails stays for later. */
	async #end(instanceId: string): Promise<void> {
		const served = this.#served.get(instanceId);
		if (!served) return;
		await Promise.all([...served.providers.values()].map((provider) => provider.close()));
		this.#served.delete(instanceId);
	}

	withdrawn(accountId: string, instanceId: string): Promise<void> {
		return this.#queued(instanceId, async () => {
			const providers = this.#served.get(instanceId)?.providers;
			await providers?.get(accountId)?.close();
			providers?.delete(accountId);
		});
	}

	switchedOff({ pluginId }: { readonly pluginId: string }): void {
		for (const [id, served] of this.#served)
			if (served.pluginId === pluginId) this.#queued(id, () => this.#end(id)).catch(ignore);
	}

	processFor({
		instanceId,
	}: Pick<PluginHostRequestContext, "instanceId">): SupervisedProcess | undefined {
		const providers = [...(this.#served.get(instanceId)?.providers.values() ?? [])];
		return providers.find((provider) => !provider.over)?.process;
	}

	close(): Promise<void> {
		this.#closing = true;
		this.#closed ??= this.#finish();
		return this.#closed;
	}
	async #finish(): Promise<void> {
		const ids = new Set([...this.#queues.keys(), ...this.#served.keys()]);
		const ends = [...ids].map((id) => this.#queued(id, () => this.#end(id)));
		const results = await Promise.allSettled(ends);
		this.#broker.close();
		if (results.every(({ status }) => status === "fulfilled")) return;
		// The next close waits again for what is left.
		this.#closed = undefined;
		refuse();
	}
}

/**
 * The live AI providers of one unlocked session. An instance's plugin runs once, for every account
 * that drafts with it. A new configuration or credential, a removal, a withdrawn consent, a plugin
 * that was switched off and the session's end each stop its calls first and wait for them.
 */
export function openAiProviderPool(options: AiProviderPoolOptions): AiProviderPool {
	const pool = new Pool(options);
	return Object.freeze<AiProviderPool>({
		provider: (accountId, instanceId) => pool.provider(accountId, instanceId),
		withdrawn: (accountId, instanceId) => pool.withdrawn(accountId, instanceId),
		switchedOff: (plugin) => pool.switchedOff(plugin),
		processFor: (context) => pool.processFor(context),
		close: () => pool.close(),
	});
}

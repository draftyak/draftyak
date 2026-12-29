import type { HostFetchResult } from "@draftyak/protocol/host-channel";
import type { CredentialKindRegistry } from "../../credentials/registry.ts";
import type { CredentialBinding, CredentialVault } from "../../credentials/vault.ts";
import { type AiProfileRegistry, createBuiltinAiProfileRegistry } from "./ai/index.ts";
import type { EgressPolicy } from "./network/index.ts";
import {
	createProviderHttpBroker,
	type ProviderHttpBroker,
	type ProviderHttpStream,
	type ProviderNativeCurrentnessFence,
	type ProviderStreamSink,
} from "./provider-http.ts";

/**
 * The inner broker's calls for responses-plan-v1 requests, with call in place of the profile: an
 * opaque handle of the owner action in progress, undefined outside one. A guard that lets a request
 * through passes assertNativeCurrent on with it.
 */
export interface GuardedProviderBroker {
	execute(
		call: object | undefined,
		candidate: unknown,
		binding: unknown,
		reference: string | undefined,
		credential: CredentialBinding | undefined,
		signal: AbortSignal,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): Promise<HostFetchResult>;
	stream(
		call: object | undefined,
		candidate: unknown,
		binding: unknown,
		reference: string | undefined,
		credential: CredentialBinding | undefined,
		signal: AbortSignal,
		sink: ProviderStreamSink,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): ProviderHttpStream;
}
export interface ProductionProviderBrokerOptions {
	/** Comes with wrap or not at all; the built-in registry in its place refuses responses-plan-v1. */
	readonly registry?: AiProfileRegistry;
	readonly wrap?: (inner: ProviderHttpBroker) => GuardedProviderBroker;
	readonly vault?: CredentialVault;
	readonly networkPolicy: EgressPolicy;
	readonly credentialKinds?: CredentialKindRegistry;
	/** Read as each responses-plan-v1 request arrives. */
	readonly currentCall?: () => object | undefined;
}

function failedStream(error: unknown): ProviderHttpStream {
	const failure = Promise.reject(error);
	// The caller may await either promise or none.
	void failure.catch(() => undefined);
	return Object.freeze({ response: failure, completion: failure, start() {}, cancel() {} });
}

/**
 * The one construction for production. Every responses-plan-v1 request goes through the wrapper, and
 * no broker over the given registry is handed out without it.
 */
export function createProductionProviderBroker(
	options: ProductionProviderBrokerOptions,
): ProviderHttpBroker {
	const { registry, wrap, vault, networkPolicy, credentialKinds, currentCall } = options;
	// Null counts as missing: a registry with a null wrapper would go unguarded.
	if (!registry !== !wrap) throw new TypeError("Provider registry and wrapper go together");
	const inner = createProviderHttpBroker({
		registry: registry ?? createBuiltinAiProfileRegistry(),
		vault,
		networkPolicy,
		credentialKinds,
	});
	const guarded = wrap?.(inner);
	if (wrap && (typeof guarded?.execute !== "function" || typeof guarded.stream !== "function"))
		throw new TypeError("Provider wrapper returned no guarded broker");
	return Object.freeze<ProviderHttpBroker>({
		execute: async (profile, ...request) =>
			guarded && profile === "responses-plan-v1"
				? guarded.execute(currentCall?.(), ...request)
				: inner.execute(profile, ...request),
		stream(profile, ...request) {
			if (!guarded || profile !== "responses-plan-v1") return inner.stream(profile, ...request);
			try {
				return guarded.stream(currentCall?.(), ...request);
			} catch (error) {
				return failedStream(error);
			}
		},
		close: () => inner.close(),
	});
}

import type { NativeDevicePeer } from "../authz/native-peer.ts";
import type { WorkScope } from "../jobs/database.ts";
import { captureEgressPolicy, type EgressPolicy } from "../plugins/broker/network/index.ts";
import type { EndpointClassification } from "./classification.ts";
import {
	NativeProviderConsent,
	type ProviderConsentTarget,
	ProviderPolicyError,
} from "./consent.ts";

const authorize = NativeProviderConsent.prototype.authorize;
const revalidate = NativeProviderConsent.prototype.revalidate;
/** Fresh canonical facts plus current native consent; never a replacement broker verifier. */
export class NativeProviderRouting {
	readonly #consent: NativeProviderConsent;
	readonly #network: EgressPolicy;
	readonly #issued = new WeakSet<EndpointClassification>();
	constructor(consent: NativeProviderConsent, network: EgressPolicy) {
		this.#consent = consent;
		this.#network = captureEgressPolicy(network);
	}
	authorize(
		peer: NativeDevicePeer,
		target: ProviderConsentTarget,
		signal: AbortSignal,
	): Promise<EndpointClassification> {
		return authorize
			.call(this.#consent, peer, target, this.#network, signal)
			.then((classification) => {
				this.#issued.add(classification);
				return classification;
			});
	}
	/** Check after queued work settles and inside the same scope as the actual append/commit. */
	revalidate(
		scope: WorkScope,
		peer: NativeDevicePeer,
		target: ProviderConsentTarget,
		classification: EndpointClassification,
	): void {
		if (!this.#issued.has(classification)) throw new ProviderPolicyError();
		revalidate.call(this.#consent, scope, peer, target, classification);
	}
}

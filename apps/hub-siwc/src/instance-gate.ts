/** What composeSiwc's lookup gives for an AI instance that signs in with ChatGPT. */
export interface SiwcInstanceInfo {
	readonly name: string;
	readonly auth: unknown;
}

/** Answers only for sign-in instances: an API-key instance and an unknown id both give undefined. */
export interface SiwcInstances {
	describe(instance: string): SiwcInstanceInfo | undefined;
}

export type SiwcGateKind = "sign-in" | "disconnect";

/** One sign-in or disconnect per instance at a time. */
export interface SiwcInstanceGate {
	enter(instance: string, kind: SiwcGateKind): (() => void) | undefined;
	holder(instance: string): SiwcGateKind | undefined;
}

export const SIWC_NOT_SIWC_LINE = "That AI instance doesn't sign in with ChatGPT.";
export const SIWC_BUSY_LINE = "Another sign-in or disconnect is running. Try again when it ends.";

export interface SiwcSignInHint {
	readonly clientId: string;
	readonly idTokenHint: string;
}

/** What a sign-in needs from the saved ones. */
export interface SiwcSignInHints {
	/** Reads a saved sign-in's hint for a device's returning sign-in; null when there is none. */
	signInHint(instance: string, signal: AbortSignal): Promise<SiwcSignInHint | null>;
	/** Resolves once every revocation started for a saved sign-in's tokens has ended. */
	settled(): Promise<void>;
}

export function createSiwcInstanceGate(): SiwcInstanceGate {
	const holders = new Map<string, { readonly kind: SiwcGateKind }>();
	return Object.freeze({
		enter(instance: string, kind: SiwcGateKind): (() => void) | undefined {
			if (typeof instance !== "string" || (kind !== "sign-in" && kind !== "disconnect"))
				throw new TypeError("Instance gate refused");
			if (holders.has(instance)) return undefined;
			const hold = Object.freeze({ kind });
			holders.set(instance, hold);
			return () => {
				if (holders.get(instance) === hold) holders.delete(instance);
			};
		},
		holder(instance: string): SiwcGateKind | undefined {
			return holders.get(instance)?.kind;
		},
	});
}

import { CredentialKindRegistry, CredentialRefusal } from "../credentials/registry.ts";
import { CredentialRefreshError } from "../credentials/vault.ts";
import { createAiProfileRegistry } from "../plugins/broker/ai/profile-registry.ts";
import { responsesSchema } from "../plugins/broker/ai/schemas.ts";
import { AiVerificationError, refuse } from "../plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../plugins/broker/ai/verifiers.ts";
import {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../plugins/broker/network/index.ts";
import { ProviderHttpError } from "../plugins/broker/provider-http.ts";
import type { HubCompositionRuntime } from "./composition.ts";
import { newId } from "./ids.ts";

/** What a composition's adapter is called with, once per session. */
export const HUB_COMPOSITION_RUNTIME: HubCompositionRuntime = Object.freeze({
	captureEgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
	createPinnedHttpsConnection,
	createAiProfileRegistry,
	AiVerificationError,
	builtinRegistrations,
	refuse,
	responsesSchema,
	ProviderHttpError,
	CredentialRefusal,
	CredentialKindRegistry,
	CredentialRefreshError,
	newId,
});

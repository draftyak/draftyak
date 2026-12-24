import { ProviderHttpError } from "@draftyak/hub";
import {
	AiVerificationError,
	createAiProfileRegistry,
} from "../../../../apps/hub/src/plugins/broker/ai/index.ts";
import { responsesSchema } from "../../../../apps/hub/src/plugins/broker/ai/schemas.ts";
import { refuse } from "../../../../apps/hub/src/plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../../../../apps/hub/src/plugins/broker/ai/verifiers.ts";
import { createSiwcBroker, type SiwcBroker } from "../../../../apps/hub-siwc/src/broker.ts";
import { PLAN_INPUT, PLAN_PIN } from "./helpers.ts";

export type {
	SiwcAudit,
	SiwcBroker,
	SiwcBrokerHub,
	SiwcCall,
	SiwcDenial,
	SiwcOperation,
	SiwcPlanBroker,
} from "../../../../apps/hub-siwc/src/broker.ts";
export {
	SIWC_MODELS_URL,
	SIWC_PROFILE,
	SIWC_RESPONSES_URL,
	type SiwcPin,
} from "../../../../apps/hub-siwc/src/verifier.ts";
export {
	RESPONSES_SIWC_ERRORS,
	RESPONSES_SIWC_FIELDS,
	type ResponsesSiwcErrorCode,
	type ResponsesSiwcFake,
	type ResponsesSiwcStep,
	withSiwc,
} from "../../../../packages/fakes-siwc/src/responses-siwc.ts";
export {
	createSiwcAuthFake,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_SCOPES,
	type SiwcAuthFake,
} from "../../../../packages/fakes-siwc/src/siwc-auth.ts";
export { siwcHostileTable } from "../../../../packages/fakes-siwc/src/siwc-hostile-requests.ts";

/** The one plan broker every test uses, over the hub's own pieces. */
export const siwcBroker: SiwcBroker = createSiwcBroker(
	Object.freeze({
		createAiProfileRegistry,
		AiVerificationError,
		builtinRegistrations,
		refuse,
		ProviderHttpError,
		responsesSchema,
	}),
);
export const verify: SiwcBroker["verify"] = siwcBroker.verify;
export const siwcDraftBody: SiwcBroker["siwcDraftBody"] = siwcBroker.siwcDraftBody;
export const beginSiwcCall: SiwcBroker["beginSiwcCall"] = siwcBroker.beginSiwcCall;
export const closeSiwcCall: SiwcBroker["closeSiwcCall"] = siwcBroker.closeSiwcCall;
export const createSiwcAiProfileRegistry: SiwcBroker["createSiwcAiProfileRegistry"] =
	siwcBroker.createSiwcAiProfileRegistry;
export const guardSiwcPlanBroker: SiwcBroker["guardSiwcPlanBroker"] =
	siwcBroker.guardSiwcPlanBroker;

const pinned = siwcBroker.siwcDraftBody(PLAN_PIN, PLAN_INPUT) as {
	readonly text: { readonly format: { readonly schema: Record<string, unknown> } };
};
/** The schema every fake and table takes; no test passes one of its own. */
export const HUB_SCHEMA: Record<string, unknown> = pinned.text.format.schema;

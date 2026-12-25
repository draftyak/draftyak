import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";

/** Where a profile's own provider takes drafts; a profile that isn't listed has no such address. */
export const OWN_ENDPOINTS: Readonly<Partial<Record<AiProfile, string>>> = Object.freeze({
	"messages-api-v1": "https://api.anthropic.com/v1/messages",
	"responses-api-v1": "https://api.openai.com/v1/responses",
});

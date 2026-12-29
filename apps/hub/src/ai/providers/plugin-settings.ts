import {
	type AiProviderSettings,
	captureAiProviderSettings,
	compatibleEndpointPath,
	MESSAGES_FALLBACK_MODELS,
} from "../../plugins/broker/ai/index.ts";
import { aiInstanceDestination } from "../instances/configuration.ts";

export interface PluginSettings {
	/** What the hub holds each request of the plugin to. */
	readonly settings: AiProviderSettings;
	/** What the plugin's process starts from: the same, as far as the plugin reads it. */
	readonly config: Readonly<Record<string, unknown>>;
}

/**
 * What the plugin of an owner's server starts from, or null where plain http isn't allowed. A name
 * counts as the farthest place it may lead to. The hub looks it up again before each request.
 */
function serverConfig(
	endpoint: string,
	model: string,
	{ format, allowPlaintextLan }: Extract<AiProviderSettings, { readonly kind: "compatible" }>,
): PluginSettings["config"] | null {
	const { protocol, origin, hostname } = new URL(endpoint);
	const plain = protocol === "http:";
	const destination =
		aiInstanceDestination({ endpoint, format }) ?? (plain ? "local-network" : "cloud");
	const near = destination === "local" || (destination === "local-network" && allowPlaintextLan);
	if (
		endpoint !== `${origin}${compatibleEndpointPath(format)}` ||
		(protocol !== "https:" && !(plain && near))
	)
		return null;
	return {
		endpoint,
		model,
		format,
		allowPlaintextLan,
		resolution: { hostname, destination },
	};
}

/**
 * An instance's settings for the plugin that builds its requests to `endpoint`. Null when the plugin
 * would refuse them, or can't be told and so would only make requests that the hub refuses.
 */
export function readPluginSettings(
	profile: string,
	endpoint: string,
	model: string,
	raw: unknown,
): PluginSettings | null {
	let settings: AiProviderSettings;
	try {
		settings = captureAiProviderSettings(raw);
	} catch {
		return null;
	}
	if (profile === "messages-api-v1") {
		if (
			settings.kind !== "messages" ||
			!/^claude-[a-z0-9.-]{1,64}$/.test(model) ||
			settings.stream !== "omit" ||
			settings.fallback !== MESSAGES_FALLBACK_MODELS.has(model)
		)
			return null;
		const { effort, maxTokens } = settings;
		return { settings, config: { model, effort, maxTokens } };
	}
	if (profile === "chat-completions-v1") {
		const config = settings.kind === "compatible" ? serverConfig(endpoint, model, settings) : null;
		return config && { settings, config };
	}
	if (settings.kind !== "responses") return null;
	const { effort } = settings;
	return { settings, config: effort === undefined ? {} : { effort } };
}

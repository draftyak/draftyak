import {
	type AiProviderSettings,
	captureAiProviderSettings,
	MESSAGES_FALLBACK_MODELS,
} from "../../plugins/broker/ai/index.ts";

export interface PluginSettings {
	/** What the hub holds each request of the plugin to. */
	readonly settings: AiProviderSettings;
	/** What the plugin's process starts from: the same, as far as the plugin reads it. */
	readonly config: Readonly<Record<string, unknown>>;
}

/**
 * An instance's settings for the plugin that builds its requests. Null when the plugin would refuse
 * them, or can't be told and so would only make requests that the hub refuses.
 */
export function readPluginSettings(
	profile: string,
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
	// A compatible server's plugin needs its address too, and doesn't draft this way.
	if (profile === "chat-completions-v1" || settings.kind !== "responses") return null;
	const { effort } = settings;
	return { settings, config: effort === undefined ? {} : { effort } };
}

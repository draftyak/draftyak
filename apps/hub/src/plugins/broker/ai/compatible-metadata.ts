import { ModelId } from "@draftyak/protocol/ai-provider-v1";
import { parseStrict } from "@draftyak/protocol/jcs";
import { copyBoundedBytes, fields, record, text, vector } from "./boundary.ts";
import type { AiRequestLifecycle } from "./messages-metadata.ts";
import { type CompatibleMetadataBindingWithoutNetwork, refuse } from "./types.ts";

const MAX_LIST_BYTES = 1_048_576;
const MAX_MODELS = 500;

export function captureCompatibleMetadataBinding(
	raw: unknown,
): CompatibleMetadataBindingWithoutNetwork {
	const value = fields(raw, [
		"operation",
		"configuration",
		"input",
		"authentication",
		"expectedDestination",
	]);
	if (value.operation !== "ai_models_list" && value.operation !== "ai_probe") refuse();
	const required = ["profile", "endpoint", "format", "allowPlaintextLan"];
	const configuration = fields(value.configuration, [...required, "model"], required);
	const endpoint = text(configuration.endpoint, 2048);
	const path = configuration.format === "ollama" ? "/api/chat" : "/v1/chat/completions";
	if (
		configuration.profile !== "chat-completions-v1" ||
		!["json_schema", "json_object", "ollama"].includes(configuration.format as string) ||
		typeof configuration.allowPlaintextLan !== "boolean" ||
		!URL.canParse(endpoint) ||
		endpoint !== `${new URL(endpoint).origin}${path}`
	)
		refuse();
	const input = fields(value.input, value.operation === "ai_probe" ? ["model"] : [], []);
	for (const source of [configuration, input])
		if ("model" in source && !ModelId.safeParse(source.model, { jitless: true }).success) refuse();
	if (
		!["provider-key", "none"].includes(value.authentication as string) ||
		!["local", "local-network", "cloud"].includes(value.expectedDestination as string) ||
		(value.authentication === "none" && value.expectedDestination !== "local")
	)
		refuse();
	return Object.freeze({
		...value,
		configuration: Object.freeze(configuration),
		input: Object.freeze(input),
	}) as unknown as CompatibleMetadataBindingWithoutNetwork;
}

export function compatibleMetadataEndpoint(
	binding: CompatibleMetadataBindingWithoutNetwork,
): string {
	const { endpoint, format } = binding.configuration;
	return `${new URL(endpoint).origin}${format === "ollama" ? "/api/tags" : "/v1/models"}`;
}

/** Bounds the answer only; the plugin still reads it and the contract still checks its result. */
export function compatibleMetadataLifecycle(
	binding: CompatibleMetadataBindingWithoutNetwork,
): AiRequestLifecycle {
	const controller = new AbortController();
	return Object.freeze<AiRequestLifecycle>({
		signal: controller.signal,
		maxResponseBytes: MAX_LIST_BYTES,
		bindCredential: () => undefined,
		complete(status, body) {
			try {
				const bytes = copyBoundedBytes(body, MAX_LIST_BYTES);
				// A server error goes to the plugin as it is.
				if (status >= 300) return;
				const list = record(parseStrict(bytes));
				vector(binding.configuration.format === "ollama" ? list.models : list.data, MAX_MODELS);
			} catch {
				refuse();
			}
		},
		acknowledge: () => undefined,
		fail: () => controller.abort(),
	});
}

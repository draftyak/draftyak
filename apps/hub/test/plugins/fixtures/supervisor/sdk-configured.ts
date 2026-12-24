import { defineAiProviderPlugin, serveBootstrapped } from "@draftyak/sdk";

// A real SDK provider that serves only once the hub has handed it a configuration, and whose answers
// come from it. It is bundled into one module at test time.
await serveBootstrapped((instance) =>
	defineAiProviderPlugin({
		manifest: {
			id: "dytest-configured",
			version: "1.0.0",
			sdk: "1.0.0",
			isolation: "standard",
			kind: "ai-provider",
			contract: { extension: "io.github.draftyak/ai-provider", version: 1 },
			auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
			credentials: { mode: "brokered", urlSecrets: [] },
			permissions: {},
			dataClasses: ["dytest.content"],
			license: "Apache-2.0",
			egress: { profile: "messages-api-v1" },
		},
		describe: () => ({ name: `DYTEST ${instance.id}`, structuredOutput: "validated" }),
		listModels: (_args, context) => ({
			models: [{ id: String(context.instance?.config.model), fallbacks: false }],
		}),
		probe: ({ model }) => {
			if (model === "dytest-exit") process.exit(7);
			return { status: "ok" };
		},
		generateDraft: () => ({
			kind: "unexpected",
			model: "test-model",
			fallback: false,
			usage: { input: 1, output: 1 },
			stopReason: null,
		}),
	}),
);

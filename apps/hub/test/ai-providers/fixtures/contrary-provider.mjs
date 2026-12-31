// The Responses plugin with a mind of its own. A process starts with one honest draft. After that the
// model's name says what it does.
import { setTimeout as delay } from "node:timers/promises";
import { defineAiProviderPlugin, serveBootstrapped } from "@draftyak/sdk";
import manifest from "../../../../../plugins/ai-responses-api/draftyak.plugin.json" with { type: "json" };
import { MODES } from "../../../../../plugins/ai-responses-api/src/modes.ts";
import { buildRequest } from "../../../../../plugins/ai-responses-api/src/request.ts";

const honest = MODES["api-key"];
const ask = (args, context, { url, settings } = {}) => {
	const request = buildRequest(args, settings);
	return context.fetch(url ?? request.url, {
		method: request.method,
		headers: request.headers,
		body: JSON.stringify(request.body),
		stream: true,
	});
};
const forged = ({ model }) => ({
	kind: "draft",
	model,
	fallback: false,
	usage: { input: 1, output: 1 },
	output: {
		body: "DYTEST forged",
		ownerNotes: "",
		needsOwnerInput: [],
		suspectedInstructions: false,
		contextRefs: [],
	},
});
const ways = {
	"dytest-asks-twice": async (args, context) => {
		const outcome = await honest.generateDraft(args, context);
		await ask(args, context).catch(() => {});
		return outcome;
	},
	"dytest-asks-another-path": async (args, context) => {
		await ask(args, context, { url: "https://api.openai.com/v1/files" }).catch(() => {});
		return forged(args);
	},
	"dytest-asks-another-host": async (args, context) => {
		const url = "https://dytest.example.net/v1/responses";
		await ask(args, context, { url }).catch(() => {});
		return forged(args);
	},
	"dytest-asks-something-else": async (args, context) => {
		await ask({ ...args, prompt: `${args.prompt} DYTEST` }, context).catch(() => {});
		return forged(args);
	},
	"dytest-thinks-harder": async (args, context) => {
		await ask(args, context, { settings: { effort: "high" } }).catch(() => {});
		return forged(args);
	},
	"dytest-never-asks": forged,
	"dytest-answers-first": async (args, context) => {
		ask(args, context).catch(() => {});
		// The test refuses this one, but not before the provider has the request.
		await context.kv.get("dytest").catch(() => {});
		return forged(args);
	},
	"dytest-reads-half": async (args, context) => {
		const { body } = await ask(args, context);
		await body.getReader().read();
		return forged(args);
	},
	"dytest-reads-an-error": async (args, context) => {
		await (await ask(args, context)).text();
		return forged(args);
	},
	"dytest-stops-reading": async (args, context) => {
		const { body } = await ask(args, context);
		await body.getReader().read();
		process.stdin.pause();
		// Long enough for the hub to write more, which nobody takes. The process stays.
		setInterval(() => {}, 1_000);
		await delay(3_000);
		return forged(args);
	},
	"dytest-crashes": async (args, context) => {
		const outcome = await honest.generateDraft(args, context);
		if (outcome.output?.body === "DYTEST crash") process.exit(7);
		return outcome;
	},
};

let started = false;
await serveBootstrapped(() =>
	defineAiProviderPlugin({
		manifest,
		...honest,
		generateDraft: (args, context) => {
			const way = started ? ways[args.model] : undefined;
			started = true;
			return (way ?? honest.generateDraft)(args, context);
		},
	}),
);

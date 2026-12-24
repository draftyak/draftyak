import type { Effort, Settings } from "@draftyak/ai-responses-api";
import { EFFORTS, ResponsesError, readDraft } from "@draftyak/ai-responses-api";
import type { AiProviderPluginDefinition } from "@draftyak/sdk/ai-provider";
import type { PluginContext } from "@draftyak/sdk/context";
import { hostRefusal } from "./broker-refused.ts";
import { siwcPluginError } from "./failure.ts";
import { parsePlanModels, planModelsResponse, planProbe } from "./models.ts";
import {
	checkPlanDraftSize,
	type PlanFetch,
	planFetch,
	sendPlanDraft,
	sendPlanModels,
} from "./request.ts";
import { planDraftResponse } from "./stream.ts";

export type SiwcHandlers = Pick<
	AiProviderPluginDefinition,
	"describe" | "listModels" | "probe" | "generateDraft"
>;

const PROGRESS_INTERVAL_MS = 10_000;

// One host fetch per call. A host refusal replaces whatever the SDK made of the rejection; a
// failure after the answer arrived keeps the reader's own.
async function guarded<T>(
	context: PluginContext,
	run: (plan: PlanFetch) => Promise<T>,
): Promise<T> {
	const plan = planFetch(context);
	try {
		if (context.signal.aborted) throw new ResponsesError("ABORTED");
		return await run(plan);
	} catch (error) {
		const rejected = plan.rejection();
		throw siwcPluginError(rejected ? hostRefusal(rejected.reason, context.signal) : error);
	}
}

/** What an instance sets: an effort or nothing. A refusal never repeats what the owner entered. */
export function readSettings(config: Readonly<Record<string, unknown>>): Settings {
	const { effort, ...others } = config;
	if (
		Object.keys(others).length > 0 ||
		(effort !== undefined && (typeof effort !== "string" || !EFFORTS.includes(effort as Effort)))
	)
		throw new ResponsesError("INVALID_INPUT");
	return effort === undefined ? {} : { effort: effort as Effort };
}

const models = (plan: PlanFetch, signal: AbortSignal): Promise<unknown> =>
	planModelsResponse((sent) => sendPlanModels(plan.fetch, sent), signal);

export const siwcHandlers: Readonly<SiwcHandlers> = Object.freeze<SiwcHandlers>({
	describe: () => ({ name: "Responses ChatGPT plan", structuredOutput: "native" }),
	listModels: (_args, context) =>
		guarded(context, async (plan) => parsePlanModels(await models(plan, context.signal))),
	probe: ({ model }, context) =>
		guarded(context, async (plan) => planProbe(await models(plan, context.signal), model)),
	generateDraft: (request, context) =>
		guarded(context, async (plan) => {
			const configured = readSettings(context.instance?.config ?? {});
			checkPlanDraftSize(request, configured);
			let active = true;
			let progress = 0;
			const report = (): void => {
				if (active && !context.signal.aborted)
					void context.progress(progress++).catch(() => undefined);
			};
			const timer = setInterval(report, PROGRESS_INTERVAL_MS);
			const stop = (): void => {
				active = false;
				clearInterval(timer);
			};
			context.signal.addEventListener("abort", stop, { once: true });
			try {
				report();
				const response = await planDraftResponse(
					(signal) => sendPlanDraft(plan.fetch, request, configured, signal),
					context.signal,
				);
				return readDraft(response, request.contextIds);
			} finally {
				stop();
				context.signal.removeEventListener("abort", stop);
			}
		}),
});

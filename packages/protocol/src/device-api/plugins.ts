import * as z from "zod";
import { Ulid } from "../scalars.ts";

/** The selection that the person saw in the plugin list. */
export interface PluginDisableRequest {
	readonly registryId: string;
	readonly versionId: string;
	readonly registryGeneration: number;
}
/** The same plugin and version, switched off at the next generation. */
export interface PluginDisabled {
	readonly registryId: string;
	readonly versionId: string;
	readonly registryGeneration: number;
}
// The ids and generations have the forms of a plugin review's subject.
const selection = (registryGeneration: z.ZodInt) =>
	z
		.strictObject({ registryId: Ulid, versionId: Ulid, registryGeneration })
		.refine(({ registryId, versionId }) => registryId !== versionId, {
			message: "a plugin and its version have different ids",
		});
export const PluginDisableRequest: z.ZodType<PluginDisableRequest> = selection(
	z
		.int()
		.min(1)
		.max(Number.MAX_SAFE_INTEGER - 1)
		.meta({ description: "The generation of the selection that the person saw." }),
).meta({ id: "draftyak.device-api.PluginDisableRequest" });
export const PluginDisabled: z.ZodType<PluginDisabled> = selection(
	z
		.int()
		.min(2)
		.max(Number.MAX_SAFE_INTEGER)
		.meta({ description: "The generation after the change: the asked one plus 1." }),
).meta({ id: "draftyak.device-api.PluginDisabled" });

/** Whether `answer` says that exactly the selection that `request` names is off. */
export function checkPluginDisabled(answer: unknown, request: unknown): boolean {
	try {
		const off = PluginDisabled.safeParse(answer),
			asked = PluginDisableRequest.safeParse(request);
		return (
			off.success &&
			asked.success &&
			off.data.registryId === asked.data.registryId &&
			off.data.versionId === asked.data.versionId &&
			off.data.registryGeneration === asked.data.registryGeneration + 1
		);
	} catch {
		return false;
	}
}

import {
	captureHubComposition,
	type HubComposition,
	type HubCompositionLoader,
} from "../kernel/composition.ts";
import { HUB_COMPOSITION_RUNTIME } from "../kernel/composition-runtime.ts";
import { HubSessionError } from "./session.ts";

/**
 * Loads the optional module and makes the composition of one session. Whatever else opens a store
 * file in this process, such as a restore, takes the `entry` of this result. A failure keeps nothing
 * of its cause.
 */
export async function loadHubComposition(load: HubCompositionLoader): Promise<HubComposition> {
	try {
		const { default: adapter } = await load();
		return captureHubComposition(adapter(HUB_COMPOSITION_RUNTIME));
	} catch {
		throw new HubSessionError("COMPOSITION_UNAVAILABLE");
	}
}

import type { BundledPluginId } from "../installer/index.ts";
import type { PluginRelease } from "./release.ts";
import type { PluginActivations } from "./service.ts";

/** Each service's last pass. The next one waits for it, so nothing is unpacked twice at once. */
const passes = new WeakMap<PluginActivations, Promise<unknown>>();

async function stageEach(
	activations: PluginActivations,
	{ versions }: Pick<PluginRelease, "versions">,
): Promise<readonly BundledPluginId[]> {
	const failed: BundledPluginId[] = [];
	for (const { id, version } of versions) {
		try {
			// One that waits already is unpacked again only if its files are gone or damaged.
			if (!activations.isOn(id, version)) await activations.stage(id, version);
		} catch {
			failed.push(id);
		}
	}
	return Object.freeze(failed);
}

/**
 * Makes the release's version of each plugin ready for the owner's review, one after the other,
 * unless it is on. What is ready stays so only until the plugin's next change, so this belongs after
 * each switch-off too. A closing hub refuses all that is left. Resolves to the plugins that failed.
 */
export function stageShippedPlugins(
	activations: PluginActivations,
	release: Pick<PluginRelease, "versions">,
): Promise<readonly BundledPluginId[]> {
	const pass = Promise.resolve(passes.get(activations)).then(() => stageEach(activations, release));
	passes.set(
		activations,
		pass.catch(() => undefined),
	);
	return pass;
}

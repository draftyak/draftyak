import { PILOT_PLUGIN_IDS } from "../../src/pilot-plugins.ts";

// Structural unit payloads only: the two files a release needs per plugin, without plugin code.
export function pilotPluginFixture(): Record<string, string> {
	return Object.fromEntries(
		PILOT_PLUGIN_IDS.flatMap((id) => [
			[`plugins/${id}/draftyak.plugin.json`, `${JSON.stringify({ id })}\n`],
			[`plugins/${id}/package.json`, `${JSON.stringify({ name: `@draftyak/${id}` })}\n`],
		]),
	);
}

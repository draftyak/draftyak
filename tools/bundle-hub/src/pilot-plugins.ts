import { HUB_MIGRATION_FILES } from "./hub-migrations.ts";
import type { FileRecord } from "./inventory.ts";

// The ids the hub's install policy admits; a kept test detects drift.
export const PILOT_PLUGIN_IDS: readonly string[] = Object.freeze([
	"channel-gmail",
	"channel-slack",
	"ai-messages-api",
	"ai-responses-api",
	"ai-chat-completions",
]);

const METADATA_FILES = ["draftyak.plugin.json", "package.json"];
// The hub keeps SQL of its own under plugins/; assertHubMigrations pins those exact files.
const hubFiles = new Set(HUB_MIGRATION_FILES);

function outsidePilot(entry: string): boolean {
	const [folder, id = "", ...rest] = entry.split("/");
	if (folder?.toUpperCase() !== "PLUGINS" || hubFiles.has(entry)) return false;
	return folder !== "plugins" || !PILOT_PLUGIN_IDS.includes(id) || rest.length === 0;
}

/**
 * Admit a release payload's plugins/ only as the five pilot plugins, each with both metadata files.
 * A plugin without its code still passes: not every package.json names an entry file to require.
 */
export function assertPilotPlugins(
	files: readonly Pick<FileRecord, "path" | "bytes">[],
	emptyDirectories: readonly string[] = [],
): void {
	if ([...files.map((file) => file.path), ...emptyDirectories].some(outsidePilot))
		throw new Error("hub plugins/ may hold only the five pilot plugins");
	const sizes = new Map(files.map((file) => [file.path, file.bytes]));
	if (
		PILOT_PLUGIN_IDS.some((id) =>
			METADATA_FILES.some((name) => !sizes.get(`plugins/${id}/${name}`)),
		)
	)
		throw new Error("each pilot plugin needs a nonempty draftyak.plugin.json and package.json");
}

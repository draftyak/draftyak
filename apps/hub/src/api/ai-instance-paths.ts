export const AI_INSTANCES_PATH = "/api/v1/ai/instances";
/** UTF-8 response limit. All instances an owner can have fit, each with the longest address. */
export const AI_INSTANCES_MAX_BYTES = 131_072;

/** The list, whose handler then refuses a query. What follows a slash is another route. */
export function isAiInstancesPath(path: string): boolean {
	return path === AI_INSTANCES_PATH || path.startsWith(`${AI_INSTANCES_PATH}?`);
}

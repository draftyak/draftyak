import { AI_INSTANCES_PATH } from "./ai-instance-paths.ts";

export const AI_INSTANCE_PATH = "/api/v1/ai/instances/{instanceId}";
export const AI_INSTANCE_REMOVE_PATH = "/api/v1/ai/instances/{instanceId}/remove";
/** UTF-8 limits of a new or changed instance and of its answer. */
export const AI_INSTANCE_MAX_BYTES = 4096;
/** UTF-8 response limit of a removal: 32 notices of 256 characters fit, however they are written. */
export const AI_INSTANCE_REMOVAL_MAX_BYTES = 65_536;

const CHANGED = /^\/api\/v1\/ai\/instances\/([^/?#]+)$/;
const REMOVED = /^\/api\/v1\/ai\/instances\/([^/?#]+)\/remove$/;

/** The ids are request data; the caller still has to check them. */
export function changedInstanceId(method: string, path: string): string | undefined {
	return method === "PUT" ? CHANGED.exec(path)?.[1] : undefined;
}
export function removedInstanceId(method: string, path: string): string | undefined {
	return method === "POST" ? REMOVED.exec(path)?.[1] : undefined;
}
/** The two requests with a JSON body. */
export function isAiInstanceWrite(method: string, path: string): boolean {
	return (
		(method === "POST" && path === AI_INSTANCES_PATH) ||
		changedInstanceId(method, path) !== undefined
	);
}

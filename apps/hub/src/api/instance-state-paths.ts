export const AI_INSTANCES_BASE = "/api/v1/ai/instances/";
export const AI_INSTANCE_STATE_PATH = "/api/v1/ai/instances/{instanceId}/state";
/** UTF-8 response limit of the state route. */
export const AI_INSTANCE_STATE_MAX_BYTES = 4096;

const STATE = /^\/api\/v1\/ai\/instances\/([^/?#]+)\/state$/;

/** The id is request data; the caller still has to check it. */
export function stateInstanceId(path: string): string | undefined {
	return STATE.exec(path)?.[1];
}

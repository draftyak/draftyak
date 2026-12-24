export const DRAFT_RUNS_PATH = "/api/v1/draft-runs";
export const DRAFT_RUN_PATH = "/api/v1/draft-runs/{runId}";
export const DRAFT_RUN_STOP_PATH = "/api/v1/draft-runs/{runId}/stop";
/** One part of the owner context in a prompt, in UTF-8 bytes. */
export const DRAFT_INSTRUCTION_MAX_BYTES = 8_000;
/** JSON may escape a byte of the instruction with six. */
export const DRAFT_ASK_MAX_BYTES = 49_152;
/** A run stores at most 16,384 bytes of notes. */
export const DRAFT_RUN_MAX_BYTES = 20_480;

const RUN = /^\/api\/v1\/draft-runs\/([^/?#]{26})(\/stop)?$/;

/** The complete path segment, so not a longer name that only starts like it. */
export function isDraftRunPath(path: string): boolean {
	return (
		path.startsWith(DRAFT_RUNS_PATH) && !/^[A-Za-z0-9_.~-]/.test(path.slice(DRAFT_RUNS_PATH.length))
	);
}

/** The id is request data; the caller still has to check it. */
export function draftRunTarget(
	path: string,
): { readonly runId: string; readonly stop: boolean } | undefined {
	const [, runId, stop] = RUN.exec(path) ?? [];
	return runId === undefined ? undefined : { runId, stop: stop !== undefined };
}

/** The one request with a body: its UTF-8 limit, or zero for every other request. */
export function draftRunRequestBytes(method: string, path: string): number {
	return method === "POST" && path === DRAFT_RUNS_PATH ? DRAFT_ASK_MAX_BYTES : 0;
}

/** HTTP clients announce an empty body on every POST. */
export function isBodylessDraftRunWrite(method: string, path: string): boolean {
	return method === "POST" && draftRunTarget(path)?.stop === true;
}

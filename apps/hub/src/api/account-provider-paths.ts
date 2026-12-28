export const AI_ACCOUNTS_BASE = "/api/v1/ai/accounts/";
export const ACCOUNT_ROUTING_PATH = "/api/v1/ai/accounts/{accountId}/routing";
export const ACCOUNT_PROVIDER_PATH = "/api/v1/ai/accounts/{accountId}/provider";
/** UTF-8 limits of these routes. An answer has room for every permission it may list. */
export const ACCOUNT_ROUTING_MAX_BYTES = 32_768;
export const ACCOUNT_PROVIDER_REQUEST_BYTES = 4096;
export const MAX_ACCOUNT_PERMISSIONS = 256;

const PATH = /^\/api\/v1\/ai\/accounts\/([^/?#]{26})\/(routing|provider)$/;

export interface AccountProviderRequest {
	readonly part: "routing" | "provider";
	readonly accountId: string;
}
/** What a request names, if it's one of these. The id is request data; the handler checks it. */
export function accountProviderRequest(
	method: string,
	path: string,
): AccountProviderRequest | undefined {
	const [, accountId, part] = PATH.exec(path) ?? [];
	if (accountId === undefined) return undefined;
	if (method === "GET" && part === "routing") return { part, accountId };
	return method === "PUT" && part === "provider" ? { part, accountId } : undefined;
}

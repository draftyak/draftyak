export const POLICY_BASE = "/api/v1/policy/";
export const PROVIDER_WITHDRAW_PATH = "/api/v1/policy/providers/{accountId}/{instanceId}/withdraw";
export const AUTO_DRAFT_STOP_PATH = "/api/v1/policy/auto-draft/{accountId}/stop";
/** UTF-8 response limit of these routes. */
export const POLICY_MAX_BYTES = 4096;

const WITHDRAW = /^\/api\/v1\/policy\/providers\/([^/?#]{26})\/([^/?#]{26})\/withdraw$/;
const STOP = /^\/api\/v1\/policy\/auto-draft\/([^/?#]{26})\/stop$/;

/** What a request takes back: one provider for an account, or the account's automatic drafting. */
export interface TakenBack {
	readonly accountId: string;
	readonly instanceId?: string;
}
/** The ids are request data; the caller still has to check them. */
export function takenBack(method: string, path: string): TakenBack | undefined {
	if (method !== "POST") return undefined;
	const [, account = "", instanceId = ""] = WITHDRAW.exec(path) ?? [];
	if (account !== "") return { accountId: account, instanceId };
	const accountId = STOP.exec(path)?.[1];
	return accountId === undefined ? undefined : { accountId };
}

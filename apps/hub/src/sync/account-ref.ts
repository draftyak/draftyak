import type { Account } from "@draftyak/protocol/entities/account";

/**
 * Whether the hub still keeps the account's mail for its owner, also when it syncs no more: until
 * the data is being deleted or the day for that has come.
 */
export const keepsMail = ({ status, deletionDeadline }: Account, at: number): boolean =>
	status !== "disconnecting" && (deletionDeadline === null || deletionDeadline > at);

export interface MetadataAccountRef {
	readonly accountId: string;
	readonly generation: number;
	readonly pluginInstanceId: string;
	readonly ownerEpoch: number;
	readonly mode: "full" | "read_only";
}

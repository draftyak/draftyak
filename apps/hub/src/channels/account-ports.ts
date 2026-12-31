import type {
	AccountConnectPort,
	AccountDisconnectPort,
	AccountPorts,
} from "../identity/pending-admin/accounts.ts";

/** A channel's part in connecting and disconnecting accounts: undefined for one it doesn't keep. */
export interface ChannelAccounts {
	connect?(accountId: string): AccountConnectPort | undefined;
	disconnect?(accountId: string): AccountDisconnectPort | undefined;
}

/** The ports for a session's approvals. The first channel that answers for an account has it. */
export function accountPorts(channels: readonly ChannelAccounts[]): AccountPorts {
	const connect = (accountId: string): AccountConnectPort | undefined => {
		for (const channel of channels) {
			const port = channel.connect?.(accountId);
			if (port) return port;
		}
		return undefined;
	};
	const disconnect = (accountId: string): AccountDisconnectPort | undefined => {
		for (const channel of channels) {
			const port = channel.disconnect?.(accountId);
			if (port) return port;
		}
		return undefined;
	};
	// A kind that no channel can carry out isn't offered at all.
	return Object.freeze({
		...(channels.some((channel) => channel.connect) && { connect }),
		...(channels.some((channel) => channel.disconnect) && { disconnect }),
	});
}

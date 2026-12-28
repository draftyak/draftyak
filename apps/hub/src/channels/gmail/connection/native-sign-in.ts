import { Authorizer } from "../../../authz/authorizer.ts";
import { CredentialVault } from "../../../credentials/vault.ts";
import { consumeAccountApproval } from "../../../identity/pending-admin/accounts.ts";
import type { TimerClock } from "../../../kernel/clock.ts";
import type { MasterKey } from "../../../kernel/master-key.ts";
import type { HubSession } from "../../../lifecycle/session.ts";
import { withOwnOutbox } from "../../../outbox/own-outbox.ts";
import { activePluginInstance } from "../../../plugins/activation/instances.ts";
import { captureEgressPolicy } from "../../../plugins/broker/network/index.ts";
import type { ChannelAccounts } from "../../account-ports.ts";
import { refuseFlow } from "./flow-values.ts";
import { GoogleSignInRequests } from "./google-requests.ts";
import { GmailSignIn } from "./sign-in.ts";

/** Internal session lifetime seam: the session keeps this handle and closes it. */
export interface NativeGmailSignInHandle {
	get(): GmailSignIn;
	beginClose(): void;
	close(): Promise<void>;
}

/**
 * The session's one Gmail sign-in. While the Gmail plugin isn't switched on, `start` refuses before
 * anyone is sent to Google.
 */
export function createNativeGmailSignInHandle(
	session: Pick<HubSession, "store" | "audit" | "devices" | "identity">,
	masterKey: MasterKey,
	clock: TimerClock,
): NativeGmailSignInHandle {
	let vault: CredentialVault | undefined;
	let signIn: GmailSignIn | undefined;
	let closing = false;
	const beginClose = (): void => {
		closing = true;
		signIn?.beginClose();
	};
	return Object.freeze({
		get(): GmailSignIn {
			if (closing) return refuseFlow("UNAVAILABLE");
			if (signIn === undefined) {
				const { store, audit, devices, identity } = session;
				const egressPolicy = captureEgressPolicy({ deniedAddresses: [], deniedPorts: [] });
				vault ??= new CredentialVault(store, audit, masterKey, clock);
				signIn = new GmailSignIn({
					store,
					vault,
					audit,
					authorizer: new Authorizer(devices),
					google: new GoogleSignInRequests(egressPolicy, clock),
					egressPolicy,
					withOutbox: (work) =>
						withOwnOutbox({ store, audit, devices, identity, masterKey, clock }, work),
					installations: { current: (sql) => activePluginInstance(sql, "channel-gmail") },
					approvals: { consume: consumeAccountApproval },
					clock,
				});
			}
			return signIn;
		},
		beginClose,
		async close(): Promise<void> {
			beginClose();
			await signIn?.close();
			await vault?.drain();
		},
	});
}

/** Gmail's part in the approvals: the account of the sign-in, until the next one starts. */
export function gmailAccounts(signIn: () => GmailSignIn): ChannelAccounts {
	return Object.freeze({
		connect(accountId: string): GmailSignIn | undefined {
			const service = signIn();
			return service.keeps(accountId) ? service : undefined;
		},
	});
}

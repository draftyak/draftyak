import { Authorizer } from "../../../authz/authorizer.ts";
import { CredentialVault } from "../../../credentials/vault.ts";
import type { TimerClock } from "../../../kernel/clock.ts";
import type { MasterKey } from "../../../kernel/master-key.ts";
import type { HubSession } from "../../../lifecycle/session.ts";
import { captureEgressPolicy } from "../../../plugins/broker/network/index.ts";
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
 * The session's one Gmail sign-in. It has no source yet for the active Gmail plugin instance or for
 * accepted `account.connect` approvals, so `start` refuses before anyone is sent to Google.
 */
export function createNativeGmailSignInHandle(
	session: Pick<HubSession, "store" | "audit" | "devices">,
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
				const { store, audit, devices } = session;
				const egressPolicy = captureEgressPolicy({ deniedAddresses: [], deniedPorts: [] });
				vault ??= new CredentialVault(store, audit, masterKey, clock);
				signIn = new GmailSignIn({
					store,
					vault,
					audit,
					authorizer: new Authorizer(devices),
					google: new GoogleSignInRequests(egressPolicy, clock),
					egressPolicy,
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

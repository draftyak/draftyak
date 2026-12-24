import type { AccountsController, AccountsRecord } from "../inbox/accounts-controller.ts";
import { createSnapshotStore } from "../platform/snapshot-store.ts";

export interface ChosenAccount {
	/** The directory's newest record of the account that every view works with. */
	readonly getSnapshot: () => AccountsRecord | null;
	readonly subscribe: (listener: () => void) => () => void;
	readonly choose: (accountId: string) => void;
	readonly close: () => void;
}

/** Holds the owner's choice until the directory shows that the account is gone. */
export function createChosenAccount(
	directory: Pick<AccountsController, "getSnapshot" | "subscribe">,
): ChosenAccount {
	const store = createSnapshotStore<AccountsRecord | null>(null);
	/** The rows stay known while the directory is read again. */
	let known: readonly AccountsRecord[] = [];

	function find(accountId: string): AccountsRecord | undefined {
		return known.find(({ account }) => account.id === accountId);
	}

	function follow(): void {
		const snapshot = directory.getSnapshot();
		if (snapshot.status !== "ready") return;
		known = snapshot.accounts;
		const chosen = store.getSnapshot();
		if (chosen === null) return;
		const record = find(chosen.account.id);
		// In a longer directory the account can be on another page.
		const complete = snapshot.afterId === null && snapshot.nextId === null;
		if (record !== undefined || complete) store.publish(record ?? null);
	}

	const stop = directory.subscribe(follow);
	follow();
	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		choose(accountId: string): void {
			const record = find(accountId);
			if (record !== undefined && record !== store.getSnapshot()) store.publish(record);
		},
		close(): void {
			stop();
			store.end(null);
		},
	});
}

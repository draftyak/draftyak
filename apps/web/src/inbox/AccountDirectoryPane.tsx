import { type ReactElement, useCallback, useRef, useSyncExternalStore } from "react";
import type {
	AccountsController,
	AccountsRecord,
	AccountsSnapshot,
} from "./accounts-controller.ts";
import { SIGN_IN_AGAIN, SIGN_IN_PLACE } from "./sign-in-again.ts";

export type ReadyAccountsSnapshot = Extract<AccountsSnapshot, { status: "ready" }>;

export interface AccountDirectoryPaneProps {
	readonly controller: Pick<AccountsController, "getSnapshot" | "subscribe">;
	/** A bound selection intent. Its owner supplies the outcome presentation. */
	readonly onSelectAccount?: (
		record: AccountsRecord,
		snapshot: ReadyAccountsSnapshot,
	) => void | Promise<void>;
}

type PageAction = (button: HTMLButtonElement, invoke: () => void) => void;

function readyPage(
	controller: AccountDirectoryPaneProps["controller"],
	snapshot: ReadyAccountsSnapshot,
	onSelectAccount: AccountDirectoryPaneProps["onSelectAccount"],
	runPageAction: PageAction,
): ReactElement {
	const occurrences = new Map<string, number>();
	return (
		<>
			<p role="status">Accounts on this page: {snapshot.accounts.length}</p>
			{snapshot.accounts.length === 0 && <p>No accounts on this page</p>}
			<ul aria-label="Accounts on this page">
				{snapshot.accounts.map((record) => {
					const identity = JSON.stringify([record.account.id, record.generation]);
					const occurrence = occurrences.get(identity) ?? 0;
					occurrences.set(identity, occurrence + 1);
					const label = (
						<>
							<bdi>{record.account.alias}</bdi>{" "}
							<span>{record.account.channel === "email" ? "Email" : "Chat"}</span>
						</>
					);
					return (
						<li key={JSON.stringify([identity, occurrence])}>
							{onSelectAccount === undefined ? (
								label
							) : (
								<button
									type="button"
									onClick={() => {
										try {
											const current = controller.getSnapshot();
											if (
												current !== snapshot ||
												current.status !== "ready" ||
												!current.accounts.includes(record)
											)
												return;
											void Promise.resolve(onSelectAccount(record, snapshot)).catch(() => {});
										} catch {
											// Selection outcome belongs to the caller, never an inferred permission.
										}
									}}
								>
									{label}
								</button>
							)}
							{record.signInNeeded !== null && (
								<p>
									{SIGN_IN_AGAIN[record.signInNeeded]} {SIGN_IN_PLACE}
								</p>
							)}
						</li>
					);
				})}
			</ul>
			<nav aria-label="Account pages">
				<button
					type="button"
					onClick={(event) => runPageAction(event.currentTarget, snapshot.loadFirst)}
				>
					First page
				</button>
				<button
					type="button"
					disabled={!snapshot.canPrevious}
					onClick={(event) => runPageAction(event.currentTarget, snapshot.loadPrevious)}
				>
					Previous page
				</button>
				<button
					type="button"
					disabled={!snapshot.canNext}
					onClick={(event) => runPageAction(event.currentTarget, snapshot.loadNext)}
				>
					Next page
				</button>
			</nav>
			{snapshot.historyLimit ? (
				<p role="status">Account page history limit reached.</p>
			) : snapshot.nextId === null ? (
				<p role="status">End of account directory.</p>
			) : null}
		</>
	);
}

/** Displays one controller-owned page, without owning its cursors, selection or disposal. */
export function AccountDirectoryPane({
	controller,
	onSelectAccount,
}: AccountDirectoryPaneProps): ReactElement {
	const subscribe = useCallback((notify: () => void) => controller.subscribe(notify), [controller]);
	const getSnapshot = useCallback(() => controller.getSnapshot(), [controller]);
	const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	const heading = useRef<HTMLHeadingElement>(null);
	const runPageAction: PageAction = (button, invoke) => {
		try {
			if (getSnapshot() !== snapshot) return;
			const wasFocused = button.ownerDocument.activeElement === button;
			invoke();
			// The loading state removes the initiating button. Keep focus inside the directory.
			if (wasFocused && getSnapshot() !== snapshot) heading.current?.focus();
		} catch {
			// The controller owns fixed error presentation; raw intent errors are never displayed.
		}
	};
	return (
		<section aria-label="Account directory">
			<h2 ref={heading} tabIndex={-1}>
				Accounts
			</h2>
			{snapshot.status === "idle" ? (
				<>
					<p role="status">Accounts are not loaded.</p>
					<button
						type="button"
						onClick={(event) => runPageAction(event.currentTarget, snapshot.loadFirst)}
					>
						Load accounts
					</button>
				</>
			) : snapshot.status === "loading" ? (
				<p role="status">Loading accounts</p>
			) : snapshot.status === "error" ? (
				<>
					<p role="alert">Accounts unavailable</p>
					<button
						type="button"
						onClick={(event) => runPageAction(event.currentTarget, snapshot.retry)}
					>
						Retry accounts
					</button>
				</>
			) : snapshot.status === "ready" ? (
				readyPage(controller, snapshot, onSelectAccount, runPageAction)
			) : (
				<p role="status">Account directory closed</p>
			)}
		</section>
	);
}

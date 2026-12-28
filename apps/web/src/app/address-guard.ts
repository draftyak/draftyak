export interface AddressGuardOptions {
	/** The question before the page leaves for its new address. Without one it goes at once. */
	readonly ask: () => Promise<boolean> | undefined;
	/** The address that the page still shows, with the state of its history entry. */
	readonly shown: () => { readonly href: string; readonly state: unknown };
}

/**
 * Asks before back, forward or a typed address changes the view. Create it before the router's
 * history, so that its listener comes first; the history's own blocker can't undo a typed address.
 */
export function createAddressGuard({ ask, shown }: AddressGuardOptions): { close(): void } {
	let latest = 0;

	async function hold(event: PopStateEvent): Promise<void> {
		const own = ++latest;
		const question = ask();
		if (question === undefined) return;
		event.stopImmediatePropagation();
		const leaving = await question;
		// The address has changed once more, or the page has ended.
		if (own !== latest) return;
		if (leaving) {
			window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
			return;
		}
		const { href, state } = shown();
		// The router has seen no change, so its replacement of this method stays out of it.
		History.prototype.pushState.call(window.history, state, "", href);
	}

	const listener = (event: PopStateEvent): void => void hold(event);
	window.addEventListener("popstate", listener, { capture: true });
	return Object.freeze({
		close(): void {
			latest += 1;
			window.removeEventListener("popstate", listener, { capture: true });
		},
	});
}

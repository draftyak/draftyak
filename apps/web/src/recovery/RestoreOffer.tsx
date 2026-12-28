import { type ReactElement, type ReactNode, useId } from "react";
import "./restore-offer.css";

/**
 * On the first screen, the way back for a hub that ran on another computer. All of it happens in a
 * window of the native app: this page asks for no file and no code, and gets none.
 */
export function RestoreOffer({
	action,
	busy,
	onOpen,
	children,
}: {
	readonly action: string;
	/** Another request to the native app runs. */
	readonly busy: boolean;
	readonly onOpen: () => void;
	/** What the last press led to. */
	readonly children: ReactNode;
}): ReactElement {
	const titleId = useId();
	return (
		<section className="restore-offer" aria-labelledby={titleId}>
			<h3 id={titleId}>Do you have a backup of your hub?</h3>
			<p>
				If your old computer is lost, broken or replaced, your hub can come back to this one. You
				need the backup file and the recovery code that you wrote down.
			</p>
			<button type="button" className="page-screen__link" aria-disabled={busy} onClick={onOpen}>
				{action}
			</button>
			{children}
		</section>
	);
}

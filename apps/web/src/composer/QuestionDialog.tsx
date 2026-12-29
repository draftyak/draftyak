import { type ReactElement, type ReactNode, useId, useLayoutEffect, useRef } from "react";
import { ignoreRepeatedKey } from "./ignore-repeated-key.ts";

export interface QuestionDialogProps {
	readonly open: boolean;
	readonly title: string;
	readonly reason: string;
	/** The answer that changes nothing. Escape means it too. */
	readonly onKeep: () => void;
	/** For the focus, when the button that led here can't take it back. */
	readonly onFocusLost?: () => void;
	/** The buttons. The first one gets the focus, so it has to be the one that changes nothing. */
	readonly children: ReactNode;
}

/** A question that has to be answered before anything else on the page. */
export function QuestionDialog({
	open,
	title,
	reason,
	onKeep,
	onFocusLost,
	children,
}: QuestionDialogProps): ReactElement {
	const dialog = useRef<HTMLDialogElement>(null);
	const id = useId();
	useLayoutEffect(() => {
		const element = dialog.current;
		if (element === null) return;
		if (open && !element.open) element.showModal();
		else if (!open && element.open) {
			element.close();
			// The button that led here can be gone already. The focus must not stay in a closed dialog.
			const { activeElement } = document;
			if (activeElement instanceof HTMLElement && element.contains(activeElement))
				activeElement.blur();
			if (document.activeElement === document.body) onFocusLost?.();
		}
	}, [open, onFocusLost]);
	return (
		<dialog
			ref={dialog}
			className="question-dialog"
			aria-labelledby={`${id}-title`}
			aria-describedby={`${id}-reason`}
			onKeyDown={ignoreRepeatedKey}
			// The browser tells of the closed dialog only a moment after Escape, and a press in between
			// has to find the question answered.
			onCancel={onKeep}
			onClose={() => {
				// A browser can also close the dialog without asking first.
				if (dialog.current?.open !== true) onKeep();
			}}
		>
			<h2 id={`${id}-title`}>{title}</h2>
			<p id={`${id}-reason`}>{reason}</p>
			<div className="question-dialog__choices">{children}</div>
		</dialog>
	);
}

import { type FocusEvent, type RefObject, useLayoutEffect, useRef } from "react";

/** Moves focus to the target when an update removed the control that had it. */
export function useFocusFallback(target: RefObject<HTMLElement | null>): {
	readonly onFocus: (event: FocusEvent) => void;
	readonly onBlur: (event: FocusEvent) => void;
} {
	const focused = useRef<Element | null>(null);
	useLayoutEffect(() => {
		if (focused.current === null || focused.current.isConnected) return;
		focused.current = null;
		target.current?.focus();
	});
	return {
		onFocus(event) {
			focused.current = event.target;
		},
		onBlur(event) {
			// Only the window lost focus, as it does to the review window: the control keeps it.
			if (event.target.ownerDocument.activeElement === event.target) return;
			focused.current = null;
		},
	};
}

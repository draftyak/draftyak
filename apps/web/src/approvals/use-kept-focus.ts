import { type FocusEvent, useLayoutEffect, useRef } from "react";

interface KeptFocus {
	readonly onFocusCapture: (event: FocusEvent<HTMLElement>) => void;
	readonly onBlurCapture: (event: FocusEvent<HTMLElement>) => void;
}

/**
 * An update can remove the button that has the focus. The focus then moves to the heading of the
 * closest part that is still there, and doesn't fall back to the top of the page.
 */
export function useKeptFocus(): KeptFocus {
	const path = useRef<readonly Element[]>([]);
	useLayoutEffect(() => {
		const [focused, ...parts] = path.current;
		if (focused === undefined || focused.isConnected) return;
		path.current = [];
		const { activeElement, body } = focused.ownerDocument;
		if (activeElement !== null && activeElement !== body) return;
		for (const part of parts) {
			const heading = part.isConnected && part.querySelector<HTMLElement>("h1, h2, h3");
			if (!heading) continue;
			heading.tabIndex = -1;
			heading.focus();
			return;
		}
	});
	return {
		onFocusCapture({ target, currentTarget }) {
			const elements: Element[] = [];
			let element: Element | null = target;
			while (element !== null && element !== currentTarget.parentElement) {
				elements.push(element);
				element = element.parentElement;
			}
			path.current = elements;
		},
		// React removes elements without this event. It means that the owner moved on, or went to
		// another window, where the element stays the active one.
		onBlurCapture({ target }) {
			if (target.ownerDocument.activeElement !== target) path.current = [];
		},
	};
}

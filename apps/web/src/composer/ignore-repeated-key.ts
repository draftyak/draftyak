import type { KeyboardEvent } from "react";

/** A key that is held down presses only one button, and that one only once. */
export function ignoreRepeatedKey(event: KeyboardEvent): void {
	if (event.repeat && event.key === "Enter" && event.target instanceof HTMLButtonElement)
		event.preventDefault();
}

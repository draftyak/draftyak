import type { ReactElement } from "react";

const reordering = /[\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}]/gu;

/** Whoever sent the file chose this name, so its ending always stands last. */
export function AttachmentName({ name }: { readonly name: string }): ReactElement {
	return (
		<bdi dir="ltr">
			{name.replace(
				reordering,
				(mark) => `\\u{${mark.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}}`,
			)}
		</bdi>
	);
}

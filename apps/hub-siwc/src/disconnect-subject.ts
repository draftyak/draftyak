import { type SiwcSubjectBuilder, type SiwcSubjectPorts, siwcReviewed } from "./connect-subject.ts";

// What the approval window shows for a disconnect (M1.29's disconnect subject), for the same hook.

export interface SiwcDisconnectSubject {
	readonly instance: string;
	readonly name: string;
	readonly account: string | null;
}

/** Any device the hub lets approve the kind may ask: a disconnect opens nothing in a browser. */
export function siwcDisconnectSubject(
	ports: SiwcSubjectPorts,
): SiwcSubjectBuilder<SiwcDisconnectSubject> {
	return (ids) => {
		const { instance, name, account } = siwcReviewed(ports, ids);
		return Object.freeze({ instance, name, account });
	};
}

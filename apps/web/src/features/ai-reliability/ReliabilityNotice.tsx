import type { ReactElement } from "react";

export function ReliabilityNotice(): ReactElement {
	return (
		<aside aria-label="AI reliability" role="note">
			<p>
				AI suggestions can be wrong or incomplete, so check each one. No message is sent until you
				review it and approve it with your PIN.
			</p>
		</aside>
	);
}

import type { ToolRunStatus } from "@draftyak/protocol/entities";
import type { ReactElement } from "react";

const outcomeLabels = {
	ok: "Completed",
	cached: "Cached",
	timeout: "Timed out",
	error: "Error",
	skipped: "Skipped",
	denied: "Denied",
	quarantined: "Quarantined",
} satisfies Record<ToolRunStatus, string>;

export function LookupOutcomeChips({
	statuses,
}: {
	readonly statuses: readonly ToolRunStatus[];
}): ReactElement | null {
	if (statuses.length === 0) return null;

	return (
		<ul
			aria-label="Lookup outcomes"
			style={{ display: "flex", flexWrap: "wrap", gap: "0.25rem", margin: 0, padding: 0 }}
		>
			{Array.from(new Set(statuses), (status) => (
				<li
					key={status}
					style={{
						display: "block",
						border: "1px solid currentColor",
						borderRadius: "1em",
						padding: "0.125em 0.5em",
					}}
				>
					{outcomeLabels[status]}
				</li>
			))}
		</ul>
	);
}

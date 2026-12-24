import type { DraftAuthorKind, DraftRevision } from "@draftyak/protocol/entities/draft";
import { type ReactElement, useId, useRef, useState } from "react";

export interface DraftHistoryProps {
	readonly draftId: string;
	readonly revisions: readonly DraftRevision[];
	readonly selectedRev: number;
	readonly onSelectRevision: (rev: number) => void;
}

export const AUTHORS: Readonly<Record<DraftAuthorKind, string>> = {
	owner: "Owner",
	ai: "Automation",
	agent: "Agent",
	plugin: "Plugin",
};

export function DraftHistory({
	draftId,
	revisions,
	selectedRev,
	onSelectRevision,
}: DraftHistoryProps): ReactElement {
	const heading = useId();
	const filterId = useId();
	const searchField = useRef<HTMLInputElement>(null);
	const [filter, setFilter] = useState("");
	if (
		revisions.some((revision) => revision.draftId !== draftId) ||
		new Set(revisions.map((revision) => revision.rev)).size !== revisions.length
	)
		return <p role="alert">Revision history unavailable</p>;
	const ordered = [...revisions].sort((left, right) => right.rev - left.rev);
	const query = filter.trim().toLowerCase();
	const visible = ordered.filter(
		(revision) =>
			`revision ${revision.rev}`.includes(query) ||
			AUTHORS[revision.author.kind].toLowerCase().includes(query),
	);
	const revisionLabel = ordered.length === 1 ? "revision" : "revisions";
	const resultStatus =
		visible.length === 0
			? "No matching revisions"
			: `${visible.length} of ${ordered.length} ${revisionLabel} shown`;
	return (
		<section className="draft-history" aria-labelledby={heading}>
			<h3 id={heading}>Revision history</h3>
			{ordered.length === 0 ? (
				<p>No revision history supplied</p>
			) : (
				<>
					<label htmlFor={filterId}>Filter revisions</label>{" "}
					<input
						id={filterId}
						ref={searchField}
						type="search"
						value={filter}
						onChange={(event) => setFilter(event.currentTarget.value)}
					/>
					{filter !== "" && (
						<button
							type="button"
							onClick={() => {
								setFilter("");
								searchField.current?.focus();
							}}
						>
							Clear filter
						</button>
					)}
					{query !== "" && <p role="status">{resultStatus}</p>}
					{visible.length > 0 && (
						<ol>
							{visible.map((revision) => (
								<li key={revision.rev}>
									<button
										type="button"
										aria-pressed={selectedRev === revision.rev}
										onClick={() => onSelectRevision(revision.rev)}
									>
										Revision {revision.rev}
									</button>{" "}
									<span>{AUTHORS[revision.author.kind]}</span> <code>{revision.author.id}</code>
									<p>Content hash: {revision.contentSha256}</p>
								</li>
							))}
						</ol>
					)}
				</>
			)}
		</section>
	);
}

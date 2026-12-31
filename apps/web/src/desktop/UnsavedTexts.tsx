import { type ReactElement, useId, useSyncExternalStore } from "react";
import type { UnsavedText } from "../composer/draft-controller.ts";
import type { SnapshotStore } from "../platform/snapshot-store.ts";

export type UnsavedSource = Pick<
	SnapshotStore<readonly UnsavedText[]>,
	"getSnapshot" | "subscribe"
>;

/** Shown where the way on can be to quit the app, which would take these texts with it. */
export function UnsavedTexts({ source }: { readonly source: UnsavedSource }): ReactElement | null {
	const texts = useSyncExternalStore(source.subscribe, source.getSnapshot);
	const titleId = useId();
	if (texts.length === 0) return null;
	return (
		<section className="page-unsaved" aria-labelledby={titleId}>
			<h2 id={titleId}>Your text isn't saved</h2>
			<p>
				It is in its reply again once your hub runs. Copy it from here before you quit DraftYak or
				restart this computer, because it's lost then.
			</p>
			{texts.map(({ draftId, subject, body }) => (
				<label key={draftId}>
					<span>
						Your unsaved text
						{subject !== null && (
							<>
								{" for "}
								<bdi>{subject || "No subject"}</bdi>
							</>
						)}
					</span>
					<textarea readOnly dir="auto" rows={6} value={body} />
				</label>
			))}
		</section>
	);
}

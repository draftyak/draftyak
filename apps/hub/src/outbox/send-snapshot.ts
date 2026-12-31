import { CurrentSendSnapshotV1, type Schedule } from "@draftyak/protocol/snapshot";
import type { NativeRevision } from "../drafts/revisions.ts";
import type { NativeProposalFacts } from "./propose.ts";
import { refuseProposal as refused } from "./propose-errors.ts";

/** What the hub adds to every send. */
export interface SendOrigin {
	/** The hub's own id. */
	readonly hub: string;
	/** The owner epoch of this write. */
	readonly epoch: number;
	/** The id that the new outbox item gets. */
	readonly outbox: string;
}

/**
 * What the owner reviews: the saved revision as it is, the hub's own facts about the account and
 * the thread, and the chosen time. Nothing else can get into it.
 */
export function sendSnapshotFor(
	facts: NativeProposalFacts,
	{ draft, revision, authors }: NativeRevision,
	schedule: Schedule,
	{ hub, epoch, outbox }: SendOrigin,
): CurrentSendSnapshotV1 {
	const { content } = revision;
	const common = {
		v: 1,
		hub,
		epoch,
		outbox,
		account: draft.accountId,
		conversation: draft.conversationId,
		body: { text: content.body, footer: facts.footer },
		schedule,
		source: { draft: draft.id, rev: revision.rev, authors },
	};
	const parsed = CurrentSendSnapshotV1.safeParse(
		content.channel === "email"
			? {
					...common,
					kind: "email",
					attachments: content.attachments.map(({ blobId: _, ...attachment }) => attachment),
					email: {
						...facts.email,
						to: content.to,
						cc: content.cc,
						bcc: content.bcc,
						subject: content.subject,
					},
				}
			: { ...common, kind: "chat", attachments: [], chat: facts.chat },
	);
	return parsed.success ? parsed.data : refused();
}

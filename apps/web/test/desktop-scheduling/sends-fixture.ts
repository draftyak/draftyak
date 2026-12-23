import type { ApiScheduledSend, ApiScheduledSendPage } from "@draftyak/client";
import { OutboxItem, type OutboxState, type StateReason } from "@draftyak/protocol/entities/outbox";
import { renderLocalWallTime } from "@draftyak/protocol/schedule";

export const NOW: number = Date.parse("2026-12-18T16:00:00Z");
export const ZONE = "America/Chicago";
export const sidecar: ApiScheduledSendPage["scheduling"] = {
	mode: "sidecar",
	scheduler: "running",
	syncPaused: false,
};

export const ulid = (sequence: number): string => `01K${String(sequence).padStart(23, "0")}`;

export interface SendOptions {
	readonly state?: OutboxState;
	readonly reason?: StateReason;
	readonly account?: number;
	readonly alias?: string;
	readonly notBefore?: number;
	readonly summary?: Partial<ApiScheduledSend["summary"]>;
	readonly schedule?: Partial<ApiScheduledSend["summary"]["schedule"]>;
	readonly inConversation?: boolean;
	readonly accountMode?: ApiScheduledSend["accountMode"];
	readonly hold?: ApiScheduledSend["hold"];
}

/** A send as the hub lists it, with the item and the summary in agreement. */
export function send(sequence: number, options: SendOptions = {}): ApiScheduledSend {
	const {
		state = options.reason === undefined ? "SCHEDULED" : "NEEDS_REAPPROVAL",
		account = 1,
		notBefore = Date.parse("2026-12-21T15:00:00Z"),
	} = options;
	const latenessSec = options.schedule?.latenessSec ?? 3600;
	const deliverBy = notBefore + latenessSec * 1000;
	return {
		item: OutboxItem.parse({
			id: ulid(sequence),
			accountId: ulid(9000 + account),
			draftId: ulid(5000 + sequence),
			rev: 4,
			proposedBy: { kind: "owner", id: ulid(8000) },
			contentHash: "0".repeat(64),
			flagsHash: "1".repeat(64),
			notBefore,
			deliverBy,
			requiredApprovals: 1,
			createdAt: 1,
			updatedAt: 2,
			state,
			stateReason: options.reason ?? null,
		}) as ApiScheduledSend["item"],
		summary: {
			outboxId: ulid(sequence),
			accountId: ulid(9000 + account),
			alias: options.alias ?? `dytest-${account}`,
			destination: `dytest-${sequence}@example.invalid`,
			destinationTruncated: false,
			moreRecipients: 0,
			deliverBy,
			...options.summary,
			schedule: {
				kind: "at",
				notBefore,
				zone: ZONE,
				localWallTime: renderLocalWallTime(notBefore, ZONE),
				latenessSec,
				holdIfNewInbound: true,
				...options.schedule,
			},
		},
		inConversation: options.inConversation ?? true,
		accountMode: options.accountMode ?? "full",
		hold: options.hold ?? null,
	};
}

export function page(
	sends: readonly ApiScheduledSend[],
	change: Partial<ApiScheduledSendPage> = {},
): ApiScheduledSendPage {
	return { scheduling: sidecar, holdsKnown: true, nextId: null, ...change, sends: [...sends] };
}

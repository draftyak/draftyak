import { createHmac } from "node:crypto";
import type { Account } from "@draftyak/protocol/entities/account";
import type { Flag } from "@draftyak/protocol/flags";
import { canonicalize } from "@draftyak/protocol/jcs";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { parseStatement } from "@draftyak/protocol/statements";
import { NativeDraftFreeze } from "../../src/drafts/freeze.ts";
import type { NativeDraftRevisions, NativeRevision } from "../../src/drafts/revisions.ts";
import type { ChallengeService } from "../../src/identity/challenges.ts";
import { newId } from "../../src/kernel/ids.ts";
import type {
	NativeOutboxProposals,
	NativeProposalProviders,
	NativeProposalRecord,
} from "../../src/outbox/propose.ts";
import { type NativeFixture, PIN, type TestDevice } from "../authz/native-fixture.ts";

/** The real services one hub needs to propose, approve and read an outbox item. */
export interface AccountItemHost {
	readonly native: NativeFixture;
	readonly device: TestDevice;
	readonly time: { readonly wall: number };
	readonly revisions: NativeDraftRevisions;
	readonly target: NativeOutboxProposals;
	readonly challenges: ChallengeService;
}
export type EmailAccount = Extract<Account, { channel: "email" }>;
export interface ItemText {
	readonly kind?: "now" | "at";
	readonly flags?: readonly Flag[];
	readonly to?: string;
	readonly subject?: string;
	readonly body?: string;
}
const FOOTER = "DYTEST native footer";

/** Facts for any draft, so that one account can hold many items. */
export const accountProviders: NativeProposalProviders = {
	facts: (tx, binding) => {
		const row = tx.get<{ address: string }>(
			"SELECT json_extract(account_json,'$.address') AS address FROM main.accounts WHERE id=?",
			[binding.accountId],
		);
		return (
			row && {
				kind: "email",
				accountId: binding.accountId,
				conversationId: binding.conversationId,
				dataClass: "gmail.content",
				footer: FOOTER,
				inboundWatermark: null,
				email: { from: row.address, references: [] },
			}
		);
	},
	flags: (_tx, _binding, current) => current.revision.flags,
};

export function readItem(f: AccountItemHost, outboxId: string): NativeProposalRecord {
	const value = f.target.write((tx) => f.target.get(tx, outboxId));
	if (!value) throw new Error("DYTEST outbox item missing");
	return value;
}

export function proposeItem(
	f: AccountItemHost,
	account: EmailAccount,
	{ kind, flags = [], to, subject, body }: ItemText = {},
): NativeProposalRecord {
	const current = f.native.store.write((tx) =>
		f.revisions.createInTransaction(tx, {
			draftId: newId(f.time.wall),
			accountId: account.id,
			conversationId: null,
			channel: "email",
			content: {
				channel: "email",
				to: [to ?? "dytest-recipient@example.invalid"],
				cc: [],
				bcc: [],
				subject: subject ?? "DYTEST subject",
				body: body ?? "DYTEST draft body",
				attachments: [],
			},
			flags,
			author: { kind: "owner", id: account.userId },
		}),
	);
	return proposeDraft(f, account, current, kind);
}

/** Proposes a draft as it is stored; an earlier item of it may have ended. */
export function proposeDraft(
	f: AccountItemHost,
	account: EmailAccount,
	current: NativeRevision,
	kind: "now" | "at" = "now",
): NativeProposalRecord {
	const { native, time } = f,
		{ wall } = time,
		{ content } = current.revision,
		notBefore = Math.ceil((wall + 120_000) / 60_000) * 60_000,
		outbox = newId(wall);
	if (content.channel !== "email") throw new Error("DYTEST mail draft required");
	f.target.propose(f.device.peer, {
		binding: {
			draftId: current.draft.id,
			accountId: account.id,
			conversationId: null,
			channel: "email",
		},
		expectedRev: current.revision.rev,
		snapshot: {
			v: 1,
			kind: "email",
			hub: native.identity.hid,
			epoch: native.store.read((db) => native.registry.state(db).epoch),
			outbox,
			account: account.id,
			conversation: null,
			body: { text: content.body, footer: FOOTER },
			attachments: [],
			email: {
				from: account.address,
				to: content.to,
				cc: [],
				bcc: [],
				subject: content.subject,
				references: [],
			},
			schedule:
				kind === "now"
					? { kind }
					: {
							kind,
							notBefore,
							zone: "UTC",
							localWallTime: `${new Date(notBefore).toISOString().slice(0, 16)}+00:00`,
							latenessSec: 900,
							holdIfNewInbound: true,
						},
			source: { draft: current.draft.id, rev: current.revision.rev, authors: current.authors },
		},
		dataClass: "gmail.content",
		requiredApprovals: 1,
		requiredUsers: [account.userId],
		undoWindowMs: 10_000,
		expiresAt: wall + 86_400_000,
	});
	return readItem(f, outbox);
}

/** Issues the challenge now; the returned function sends the owner's signed answer to it. */
export function challengeItem(f: AccountItemHost, outboxId: string): () => Promise<void> {
	const { device } = f,
		challenge = f.challenges.issue(device.peer, {
			kind: "approval.send.v1",
			id: outboxId,
			flagsAcked: [],
		}),
		bytes = fromBase64Url(challenge.statement),
		statement = bytes && parseStatement(challenge.kind, bytes);
	if (!statement) throw new Error("DYTEST statement missing");
	return async () => {
		await f.challenges.accept(device.peer, challenge.kind, {
			statement: challenge.statement,
			signature: signStatement(challenge.kind, statement, device.privateKey),
			pin: PIN,
		});
	};
}

export async function approveItem(
	f: AccountItemHost,
	outboxId: string,
): Promise<NativeProposalRecord> {
	await challengeItem(f, outboxId)();
	return readItem(f, outboxId);
}

/** The row the send executor leaves for its own state of the item. */
export function moveItem(
	f: AccountItemHost,
	item: NativeProposalRecord,
	state: "SENDING" | "RETRY_WAIT" | "UNKNOWN",
): NativeProposalRecord {
	const secret = f.native.key.derive("outbox");
	f.native.store.write((tx) => {
		const row = tx.get<Record<string, string | number>>(
			"SELECT id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq FROM main.outbox WHERE id=?",
			[item.id],
		);
		const signed = { ...row, state, payload: canonicalize({ ...item, state }) };
		tx.run("UPDATE main.outbox SET state=?,payload=?,mac=? WHERE id=?", [
			state,
			signed.payload,
			createHmac("sha256", secret)
				.update("draftyak/outbox-proposal/v1\n")
				.update(canonicalize(signed))
				.digest("hex"),
			item.id,
		]);
	});
	secret.fill(0);
	return readItem(f, item.id);
}

/** Claims an approved item, which uses up its draft's lock. */
export function spendItem(
	f: AccountItemHost,
	item: NativeProposalRecord,
	state: "SENDING" | "RETRY_WAIT" | "UNKNOWN",
): NativeProposalRecord {
	const freeze = new NativeDraftFreeze(f.revisions);
	f.native.store.write((tx) => {
		freeze.consumeInTransaction(tx, freeze.proofInTransaction(tx, item.binding, item.id));
	});
	return moveItem(f, item, state);
}

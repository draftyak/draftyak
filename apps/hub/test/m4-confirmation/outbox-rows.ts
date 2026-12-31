import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { canonicalize } from "@draftyak/protocol/jcs";
import { exportSpki } from "@draftyak/protocol/sign";
import { type CurrentSendSnapshotV1, contentHash } from "@draftyak/protocol/snapshot";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ Authorizer },
	{ NativeDraftFreeze, NativeDraftRevisions },
	{ newId },
	{ destroyNativeOutboxProposals, NativeOutboxProposals },
] = await Promise.all([
	import("../../src/authz/authorizer.ts"),
	import("../../src/drafts/revisions.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/outbox/propose.ts"),
]);

type State = "PENDING_APPROVAL" | "APPROVED" | "SCHEDULED" | "SENDING" | "RETRY_WAIT" | "UNKNOWN";
export interface Approver {
	readonly user: string;
	readonly device: string;
}
export interface SeededItem {
	readonly outbox: string;
	readonly approval: string;
	/** The colleague's approval, on an item that has one. */
	readonly second: string | undefined;
	readonly record: NativeProposalRecord;
}
export interface StoredItem {
	readonly state: string;
	readonly reason: string | null;
	/** True while the draft can't be edited because this message still holds it. */
	readonly locked: boolean;
	readonly approval: "live" | "consumed" | string;
	readonly second: "live" | "consumed" | string | undefined;
}

const seal = (hub: DeviceHub, purpose: "outbox" | "approvals", domain: string, value: unknown) => {
	const key = hub.transport.key.derive(purpose);
	try {
		return createHmac("sha256", key).update(domain).update(canonicalize(value)).digest("hex");
	} finally {
		key.fill(0);
	}
};
const sealApproval = (hub: DeviceHub, facts: object): string =>
	seal(hub, "approvals", "draftyak/native-approval/v1\n", facts);
const insert = (tx: SqlTransaction, table: string, values: object): void => {
	const names = Object.keys(values);
	tx.run(
		`INSERT INTO main.${table}(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`,
		Object.values(values),
	);
};

/** A second person and their device, as rows only: the hub can't add either yet. */
export function seedColleague(hub: DeviceHub): Approver {
	const { store, devices } = hub.session;
	const now = Date.now();
	const colleague = { user: newId(now), device: newId(now) };
	const spki = exportSpki(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey);
	store.write((tx) => {
		insert(tx, "users", { id: colleague.user, created_at: now });
		insert(tx, "devices", {
			id: colleague.device,
			user_id: colleague.user,
			role: "device",
			name: "DYTEST colleague",
			spki_sha256: createHash("sha256").update(Buffer.from(spki, "base64url")).digest("hex"),
			approval_key: spki,
			claim_window: "pairing",
			paired_epoch: devices.state(tx).epoch,
			paired_at: now,
		});
	});
	return colleague;
}

/** One authenticated outbox item and the approvals it was given, as the hub itself stores them. */
export function seedItem(
	hub: DeviceHub,
	state: State,
	device: string,
	colleague?: Approver,
	/** The user it is stored for; the hub's owner by default. */
	userId?: string,
): SeededItem {
	const { store, audit, devices, identity } = hub.session;
	const revisions = new NativeDraftRevisions(store, audit, hub.transport.key);
	const freeze = new NativeDraftFreeze(revisions);
	try {
		return store.write((tx) => {
			const { ownerUserId: user, epoch } = devices.state(tx);
			if (user === null) throw new Error("DYTEST hub has no owner");
			const now = Date.now();
			const at = now + 3_600_000;
			const claimed = ["SENDING", "RETRY_WAIT", "UNKNOWN"].includes(state);
			const pending = state === "PENDING_APPROVAL";
			const scheduled = state === "SCHEDULED";
			const outbox = newId(now);
			const binding = {
				accountId: newId(now),
				conversationId: newId(now),
				draftId: newId(now),
				channel: "chat" as const,
			};
			const created = revisions.createInTransaction(tx, {
				...binding,
				author: { kind: "owner", id: user },
				content: { channel: "chat", threadTs: null, broadcast: false, body: "DYTEST body" },
				flags: [],
			});
			const snapshot: CurrentSendSnapshotV1 = {
				v: 1,
				hub: identity.hid,
				epoch,
				outbox,
				account: binding.accountId,
				conversation: binding.conversationId,
				kind: "chat",
				body: { text: "DYTEST body", footer: "" },
				attachments: [],
				chat: {
					channelId: "C-DYTEST",
					channelName: "dytest",
					channelType: "public",
					external: false,
					shared: false,
					memberCount: 1,
					broadcast: false,
				},
				schedule: scheduled
					? {
							kind: "at",
							notBefore: at,
							zone: "UTC",
							localWallTime: `${new Date(at).toISOString().slice(0, 16)}+00:00`,
							latenessSec: 900,
							holdIfNewInbound: false,
						}
					: { kind: "now" },
				source: { draft: binding.draftId, rev: 1, authors: [{ kind: "owner", id: user }] },
			};
			const proof = freeze.freezeInTransaction(tx, binding, 1, snapshot);
			const { lockId, revision } = revisions.currentInTransaction(tx, binding);
			if (lockId === null) throw new Error("DYTEST draft is not frozen");
			if (claimed) freeze.consumeInTransaction(tx, proof);
			const record: NativeProposalRecord = {
				id: outbox,
				userId: userId ?? user,
				accountId: binding.accountId,
				draftId: binding.draftId,
				dataClass: "slack.content",
				snapshot,
				contentHash: contentHash(snapshot),
				flags: [],
				flagsHash: created.flagsHash,
				requiredApprovals: (colleague ? 2 : 1) + (pending ? 1 : 0),
				requiredUsers: [userId ?? user, ...(colleague ? [colleague.user] : [])].sort(),
				undoWindowMs: 0,
				expiresAt: now + 86_400_000,
				state,
				stateReason: null,
				binding,
				rev: 1,
				revisionContentHash: revision.contentSha256,
				lockId,
				notBefore: pending ? null : scheduled ? at : now,
				deliverBy: pending ? null : (scheduled ? at : now) + 900_000,
				inboundWatermark: null,
				createdAt: now,
				updatedAt: now,
			};
			const { seq } = revisions.auditOutboxInTransaction(
				tx,
				pending ? "outbox.proposed" : "outbox.approved",
				outbox,
			);
			const row = {
				id: outbox,
				user_id: record.userId,
				account_id: binding.accountId,
				draft_id: binding.draftId,
				state,
				schedule_kind: snapshot.schedule.kind,
				payload: canonicalize(record),
				audit_seq: seq,
			};
			insert(tx, "outbox", {
				...row,
				mac: seal(hub, "outbox", "draftyak/outbox-proposal/v1\n", row),
			});
			const approve = (by: Approver): string => {
				const approval = newId(now);
				const challenge = newId(now);
				insert(tx, "approval_challenges", {
					id: challenge,
					nonce: randomBytes(16).toString("base64url"),
					kind: "approval.send.v1",
					target_id: outbox,
					device_id: by.device,
					user_id: by.user,
					data_class: record.dataClass,
					epoch,
					target_version: seq,
					statement: Buffer.from("DYTEST statement"),
					issued_at: now,
					expires_at: now + 120_000,
				});
				const log = { at: now, refs: { approval, outbox } };
				audit.append(tx, {
					...log,
					id: newId(now),
					action: "approval.accepted",
					actor: { kind: "device", id: by.device },
				});
				if (claimed)
					audit.append(tx, {
						...log,
						id: newId(now),
						action: "approval.consumed",
						actor: { kind: "hub", id: null },
					});
				const facts = {
					id: approval,
					outbox_id: outbox,
					account_id: binding.accountId,
					data_class: record.dataClass,
					challenge_id: challenge,
					device_id: by.device,
					user_id: by.user,
					content_hash: record.contentHash,
					flags_hash: record.flagsHash,
					epoch,
					target_version: seq,
					iat: now,
					not_before: scheduled ? at : null,
					deliver_by: (scheduled ? at : now) + 900_000,
					accepted_at: now,
					consumed_at: claimed ? now : null,
					voided_at: null,
					void_reason: null,
					...tx.get<{ audit_seq: number; audit_mac: string }>(
						"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta WHERE singleton=1",
					),
				};
				insert(tx, "approvals", { ...facts, mac: sealApproval(hub, facts) });
				return approval;
			};
			return {
				outbox,
				approval: approve({ user, device }),
				second: colleague && approve(colleague),
				record,
			};
		});
	} finally {
		revisions.destroy();
	}
}

/** Reads through the hub's own authentication: a row it would not accept fails the test. */
export function storedItem(hub: DeviceHub, item: SeededItem): StoredItem {
	const { store, audit, devices, identity } = hub.session;
	const { key } = hub.transport;
	const revisions = new NativeDraftRevisions(store, audit, key);
	const proposals = new NativeOutboxProposals(
		store,
		audit,
		key,
		revisions,
		devices,
		new Authorizer(devices),
		identity,
	);
	try {
		return proposals.write((tx) => {
			const record = proposals.get(tx, item.outbox);
			const standing = (approval: string): string => {
				const row = tx.get<Record<string, string | number | null>>(
					"SELECT * FROM main.approvals WHERE id=?",
					[approval],
				);
				const { mac, ...facts } = row ?? {};
				if (mac !== sealApproval(hub, facts)) throw new Error("DYTEST approval is not authentic");
				return facts.consumed_at !== null ? "consumed" : String(facts.void_reason ?? "live");
			};
			if (!record) throw new Error("DYTEST item is missing");
			return {
				state: record.state,
				reason: record.stateReason,
				locked: revisions.currentInTransaction(tx, record.binding).lockId !== null,
				approval: standing(item.approval),
				second: item.second && standing(item.second),
			};
		});
	} finally {
		destroyNativeOutboxProposals(proposals);
		revisions.destroy();
	}
}

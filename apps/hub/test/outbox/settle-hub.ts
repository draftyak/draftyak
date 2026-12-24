import "reflect-metadata";
import path from "node:path";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { AuditChain } from "../../src/audit/chain.ts";
import { Authorizer } from "../../src/authz/authorizer.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftRevisions } from "../../src/drafts/revisions.ts";
import { EVENT_MIGRATIONS } from "../../src/events/log.ts";
import { CHALLENGE_MIGRATIONS } from "../../src/identity/challenges.ts";
import { DEVICE_MIGRATIONS, DeviceRegistry } from "../../src/identity/devices.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { PinService } from "../../src/identity/pin.ts";
import { JOB_MIGRATIONS } from "../../src/jobs/queue.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	NativeOutboxProposals,
	type NativeProposalFacts,
	OUTBOX_MIGRATIONS,
} from "../../src/outbox/propose.ts";
import { settleNativeOutboxSends } from "../../src/outbox/settle.ts";
import type { NativeSlackSendReceiptData } from "../../src/outbox/slack-receipt.ts";
import { type SendTicketInsert, SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import { APPROVAL_MIGRATIONS, SendApprovalVerifier } from "../../src/outbox/verifier.ts";
import type { SendClaimFacts, SendClaimInput } from "../../src/outbox/verifier-types.ts";
import { HubStore } from "../../src/store/store.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

const from = (...parts: string[]): string =>
	path.resolve(import.meta.dirname, "..", "..", ...parts);
/** What the send fixture adds to the hub of the approval tests. */
export const sendMigrations: Readonly<Record<string, string>> = {
	credentials: from("src/credentials/migrations"),
	tickets: from("src/outbox/migrations"),
	settlefaults: from("test/outbox/fixtures/settle-faults"),
};
const hubMigrations: Readonly<Record<string, string>> = {
	audit: path.join(migrations, "audit"),
	core: path.join(migrations, "core"),
	devices: DEVICE_MIGRATIONS,
	jobs: JOB_MIGRATIONS,
	events: EVENT_MIGRATIONS,
	revisions: from("src/drafts/migrations"),
	outbox: OUTBOX_MIGRATIONS,
	accounts: from("src/accounts/migrations"),
	challenges: CHALLENGE_MIGRATIONS,
	verifier: APPROVAL_MIGRATIONS,
	faults: from("test/identity/fixtures/challenge-faults"),
	...sendMigrations,
};

/** The points at which the child process stops for good. */
export const STAGES = ["issued", "requested", "storing", "stored"] as const;
export interface HubInput {
	readonly filename: string;
	readonly seed: Uint8Array;
	readonly wall: number;
	/** What the test's provider says about the conversation, one for each account. */
	readonly facts: NativeProposalFacts | readonly NativeProposalFacts[];
}
export interface ChildInput extends HubInput {
	readonly stage: (typeof STAGES)[number];
	readonly claim: SendClaimInput;
	readonly credentialReference: string;
	/** Ends this uncertain attempt instead of sending: with a receipt, or as one that wasn't found. */
	readonly later?: { readonly attemptId: string; readonly receipt?: NativeSlackSendReceiptData };
}

/** Where every request goes. Slack's answer has to name it again. */
export const SLACK_CHANNEL = "C0DYTEST01";
/** The ticket for a claimed item, with a body that stands for the rendered message. */
export function ticketFor(
	{ item, notBefore, deliverBy }: SendClaimFacts,
	credentialReference: string,
	credentialKind: SendTicketInsert["credentialKind"],
): SendTicketInsert {
	const headers = [["content-type", "application/json"]] as const,
		body = Buffer.from(JSON.stringify({ channel: SLACK_CHANNEL, text: "DYTEST rendered body" }));
	return {
		accountId: item.accountId,
		credentialReference,
		credentialGeneration: 1,
		credentialKind,
		epoch: item.snapshot.epoch,
		contentHash: item.contentHash,
		flagsHash: item.flagsHash,
		notBefore,
		deliverBy,
		outboxId: item.id,
		instanceId: newId(),
		method: "POST",
		url: "https://send.example.invalid/messages",
		contentType: "application/json",
		headers,
		body,
		approvedHeadersSha256: headersSha256(headers),
		approvedBodySha256: sha256Hex(body),
	};
}

export interface OpenHub {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly registry: DeviceRegistry;
	readonly vault: CredentialVault;
	readonly target: NativeOutboxProposals;
	readonly verifier: SendApprovalVerifier;
	readonly revisions: NativeDraftRevisions;
	readonly ledger: SendTicketLedger;
	readonly storage: SendTicketStorage;
	/** How many items the start ended. */
	readonly ended: number;
	close(): void;
}
/** Starts a hub over an existing file: the ledger ends what it finds under way, then the items follow. */
export async function openHub(
	{ filename, seed, wall, facts }: HubInput,
	clock: TimerClock = { ...systemClock, wallMs: () => wall },
): Promise<OpenHub> {
	const key = new MasterKey(seed),
		auditKey = key.derive("audit"),
		audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const store = new HubStore({
			filename,
			nativeBinding,
			masterKey: key,
			migrations: hubMigrations,
		}),
		identity = await HubIdentity.loadOrCreate(store, key),
		pins = new PinService(store, audit),
		registry = new DeviceRegistry(store, audit, pins, { identity }),
		authorizer = new Authorizer(registry),
		revisions = new NativeDraftRevisions(store, audit, key, clock),
		target = new NativeOutboxProposals(
			store,
			audit,
			key,
			revisions,
			registry,
			authorizer,
			identity,
			clock,
			{},
			{
				facts: (_tx, { accountId }) =>
					[facts].flat().find((known) => known.accountId === accountId),
				flags: (_tx, _binding, current) => current.revision.flags,
			},
		),
		verifier = new SendApprovalVerifier(store, audit, registry, authorizer, {
			identity,
			target,
			masterKey: key,
			clock,
		}),
		vault = new CredentialVault(store, audit, key),
		ledger = new SendTicketLedger(store, audit, vault, key, clock),
		storage = new SendTicketStorage(store, audit, vault, key, clock);
	return {
		store,
		audit,
		registry,
		vault,
		target,
		verifier,
		revisions,
		ledger,
		storage,
		ended: settleNativeOutboxSends(target),
		close(): void {
			storage.destroy();
			ledger.destroy();
			verifier.lock();
			target.destroy();
			revisions.destroy();
			registry.lock();
			pins.lock();
			identity.lock();
			store.close();
			audit.destroy();
			key.destroy();
		},
	};
}

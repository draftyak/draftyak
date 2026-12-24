import { types } from "node:util";
import type { SendPolicyInput } from "@draftyak/extensions";
import type { ClaimStamp } from "@draftyak/mime";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { NativeAccounts } from "../accounts/records.ts";
import { CredentialVault } from "../credentials/vault.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import type { ExtensionHost } from "../extensions/registry.ts";
import type { WorkDatabase, WorkScope } from "../jobs/database.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { assertStoreTransaction, type HubStore, type SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/account-ref.ts";
import type { NativeRawStore } from "../sync/raw-store.ts";
import { readNativeAttachmentBytes } from "./attachment-bytes.ts";
import { createClaimStamp } from "./claim-stamp.ts";
import {
	assertNativeOutboxTarget,
	NativeOutboxProposals,
	type NativeProposalRecord,
	readNativeOutboxTarget,
	writeNativeOutboxTarget,
} from "./propose.ts";
import { ProposalError } from "./propose-errors.ts";
import {
	assertNativeSendRenderMatches,
	MAX_NATIVE_SEND_BODY_BYTES,
	type NativeRenderedSend,
	NativeSendRenderError,
	renderNativeBuiltinSend,
} from "./renderers/index.ts";
import {
	type ClaimPort,
	type ClaimRequest,
	type ClaimResult,
	SchedulerError,
} from "./scheduler-ports.ts";
import {
	type ClockReading,
	snapshot as captured,
	checkClaimWindow,
	diverged,
	isBrokerDateSample,
	isWallMs,
	MIN_RETRY_MS,
	secondClock,
	watermarkMicros,
} from "./scheduler-rules.ts";
import { attemptView, type SendTicketInsert, SendTicketStorage } from "./ticket-storage.ts";
import {
	assertSendApprovalVerifier,
	claimApprovedSend,
	readSendClaim,
	type SendApprovalVerifier,
} from "./verifier.ts";

/** What a claim stores for its item: the whole ticket, and what the request was built from. */
export interface SendIssue {
	readonly ticket: SendTicketInsert;
	readonly snapshot: CurrentSendSnapshotV1;
	readonly stamp: ClaimStamp;
}
/** Stores the ticket, and whatever its channel keeps with it, synchronously and only through `tx`. */
export type SendIssuer = (tx: SqlTransaction, issue: SendIssue) => unknown;
/** Everything here belongs to one store. */
export interface SendClaimOptions {
	readonly store: HubStore;
	readonly target: NativeOutboxProposals;
	readonly verifier: SendApprovalVerifier;
	readonly revisions: NativeDraftRevisions;
	readonly accounts: NativeAccounts;
	readonly vault: CredentialVault;
	readonly attempts: SendTicketStorage;
	/** Where attachments are stored, and the database that it was made with. */
	readonly raw: NativeRawStore;
	readonly database: WorkDatabase;
	readonly policy: Pick<ExtensionHost, "evaluateSendPolicy">;
	/** For a channel that stores more than the ticket. */
	readonly issuers?: Readonly<Partial<Record<CurrentSendSnapshotV1["kind"], SendIssuer>>>;
	readonly clock?: Clock;
}
/** What a claim relies on. It is read before the request is built and once more in the last write. */
interface Due {
	readonly record: NativeProposalRecord;
	readonly version: number;
	readonly account: MetadataAccountRef;
	readonly credential: Pick<SendTicketInsert, "credentialReference" | "credentialGeneration">;
	readonly blobs: readonly string[];
}

const CHANNELS = Object.freeze({
	email: { credentialKind: "gmail-oauth", profile: "gmail-v1", render: "gmail-rfc5322" },
	chat: { credentialKind: "slack-token", profile: "slack-v1", render: "slack-postmessage" },
} as const);
const STATES: readonly unknown[] = ["APPROVED", "SCHEDULED", "RETRY_WAIT"];
const refusal = (
	reason: Extract<ClaimResult, { readonly kind: "refused" }>["reason"],
): ClaimResult => Object.freeze({ kind: "refused", reason });
const busy = (retryInMs: number = MIN_RETRY_MS): ClaimResult =>
	Object.freeze({ kind: "busy", retryInMs });
const apply = Reflect.apply;
const original = Object.freeze({
	item: NativeOutboxProposals.prototype.get,
	assertDrafts: NativeDraftRevisions.prototype.assertStore,
	draft: NativeDraftRevisions.prototype.currentInTransaction,
	account: NativeAccounts.prototype.getInTransaction,
	credential: CredentialVault.prototype.describeBindingInTransaction,
	write: SendTicketStorage.prototype.write,
	read: SendTicketStorage.prototype.read,
	attempt: SendTicketStorage.prototype.find,
	insert: SendTicketStorage.prototype.insertInTransaction,
});

function capture(raw: ClaimRequest): ClaimRequest {
	const request = captured(raw, [
			"outboxId",
			"accountId",
			"from",
			"window",
			"second",
			"checked",
			"newestInbound",
		]),
		window = captured(request.window, ["notBefore", "deliverBy"]),
		checked = captured(request.checked, ["early", "late"]);
	if (
		![request.outboxId, request.accountId].every((value) => Ulid.safeParse(value).success) ||
		!STATES.includes(request.from) ||
		![window.notBefore, window.deliverBy, checked.early, checked.late].every(isWallMs) ||
		!(request.second === null ? request.from === "APPROVED" : isBrokerDateSample(request.second)) ||
		!(request.newestInbound === null || typeof request.newestInbound === "string")
	)
		throw new SchedulerError("INVALID_INPUT");
	return Object.freeze({ ...request, window, checked }) as unknown as ClaimRequest;
}
/** Whether an item that waits for replies has got one. An unreadable time counts as a new reply. */
export function hasNewReply(
	record: Pick<NativeProposalRecord, "snapshot"> & { readonly inboundWatermark?: number | null },
	newest: string | null,
): boolean {
	const { schedule, kind } = record.snapshot;
	if (newest === null || schedule.kind !== "at" || !schedule.holdIfNewInbound) return false;
	const seen = record.inboundWatermark ?? null,
		at = watermarkMicros(kind, newest);
	return seen === null || at === undefined || at > seen;
}

/**
 * Claims one due item for its one send. The request is built, and the send policy asked last,
 * outside any transaction. One write then checks everything again, uses up the approvals, moves
 * the item to SENDING and stores its only ticket, or it changes nothing. The caller holds a claim
 * permit until the attempt's outcome is stored, and voids an item that is refused as "voided".
 */
export function createSendClaims(options: SendClaimOptions): ClaimPort {
	const { store, target, verifier, revisions, accounts, vault, attempts, raw, database, policy } =
			options,
		issuers = { ...options.issuers },
		clock = options.clock ?? systemClock;
	try {
		assertNativeOutboxTarget(target, store);
		assertSendApprovalVerifier(verifier, store);
		apply(original.assertDrafts, revisions, [store]);
		apply(original.write, attempts, [(tx) => assertStoreTransaction(store, tx)]);
		if (Object.values(issuers).some((issuer) => types.isAsyncFunction(issuer)))
			throw new ProposalError();
	} catch {
		throw new SchedulerError("SCHEDULER_CONFIG");
	}
	const now = (): ClockReading => ({ wall: clock.wallMs(), mono: clock.monotonicMs() });
	const insert: SendIssuer = (tx, { ticket }) => apply(original.insert, attempts, [tx, ticket]);

	/** The target turns every refusal in its write into its own error. Any other is the store's. */
	function write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T | ClaimResult {
		try {
			return writeNativeOutboxTarget(target, work);
		} catch (error) {
			if (error instanceof ProposalError) return refusal("state");
			throw new SchedulerError("SCHEDULER_STORE");
		}
	}
	function read(tx: SqlTransaction, request: ClaimRequest): Due | ClaimResult {
		const { outboxId, accountId, from, window } = request,
			record = apply(original.item, target, [tx, outboxId]);
		if (!record || record.accountId !== accountId || record.state !== from || from === "RETRY_WAIT")
			return refusal("state");
		if (record.notBefore !== window.notBefore || record.deliverBy !== window.deliverBy)
			return refusal("window");
		if (hasNewReply(record, request.newestInbound)) return refusal("voided");
		const item = readNativeOutboxTarget(target, tx, outboxId),
			current = apply(original.account, accounts, [tx, record.userId, accountId]);
		if (!item || !current) return refusal("state");
		const { kind, epoch } = record.snapshot,
			{ credentialKind } = CHANNELS[kind],
			{ reference, generation } = apply(original.credential, vault, [
				tx,
				{ ownerKind: "account", ownerId: accountId, kind: credentialKind },
			]),
			{ content } = apply(original.draft, revisions, [tx, record.binding]).revision;
		return {
			record,
			version: item.targetVersion,
			account: {
				accountId,
				generation: current.generation,
				pluginInstanceId: current.account.pluginInstanceId,
				ownerEpoch: epoch,
				mode: current.account.mode,
			},
			credential: { credentialReference: reference, credentialGeneration: generation },
			blobs: content.channel === "email" ? content.attachments.map(({ blobId }) => blobId) : [],
		};
	}
	/** Checks both clocks right now, against the window and against what the caller's check admitted. */
	function hold(request: ClaimRequest, started: ClockReading): ClaimResult | undefined {
		const { window, second, checked, accountId } = request,
			at = now();
		if (diverged(started, at)) return busy();
		const check = checkClaimWindow(
			window,
			at.wall,
			second === null ? at.wall : secondClock(second, at, accountId),
		);
		if (!check.ok) return "retryInMs" in check ? busy(check.retryInMs) : refusal("window");
		// A ticket needs time left.
		if (at.wall >= window.deliverBy) return refusal("window");
		// A clock was set back since then.
		return check.early < checked.early || check.late < checked.late ? busy() : undefined;
	}
	/** Builds the request twice, so that one which depends on anything else is never sent. */
	async function render(due: Due, stamp: ClaimStamp): Promise<NativeRenderedSend> {
		const { snapshot } = due.record,
			{ profile, render } = CHANNELS[snapshot.kind],
			attachments: Uint8Array[] = [];
		if (snapshot.attachments.reduce((sum, { size }) => sum + size, 0) > MAX_NATIVE_SEND_BODY_BYTES)
			throw new NativeSendRenderError();
		try {
			for (const [index, expected] of snapshot.attachments.entries()) {
				const blob = { ref: due.blobs[index] ?? "" };
				attachments.push(readNativeAttachmentBytes(raw, database, due.account, blob, expected));
			}
			const input = { snapshot, profile, declaration: { render }, stamp, attachments },
				rendered = await renderNativeBuiltinSend(input);
			assertNativeSendRenderMatches(rendered.render, await renderNativeBuiltinSend(input));
			return rendered;
		} finally {
			for (const bytes of attachments) bytes.fill(0);
		}
	}
	async function isAllowed(record: NativeProposalRecord): Promise<boolean> {
		const { snapshot, flags, userId, accountId, sealedApprovals } = record,
			decision = await policy.evaluateSendPolicy({
				phase: "claim",
				snapshot,
				flags,
				userId,
				accountId,
			} as SendPolicyInput);
		return (
			decision.kind === "require" &&
			decision.roles.length === 0 &&
			decision.approvals <= (sealedApprovals?.approvalIds.length ?? 0)
		);
	}
	function issue(
		tx: SqlTransaction,
		scope: WorkScope,
		{ record, version, account, credential }: Due,
		{ render, ...request }: NativeRenderedSend,
		stamp: ClaimStamp,
	): ClaimResult {
		const claim = claimApprovedSend(verifier, tx, scope, {
				outboxId: record.id,
				version,
				accountGeneration: account.generation,
			}),
			{ item, notBefore, deliverBy } = readSendClaim(verifier, tx, scope, claim),
			{ snapshot, contentHash, flagsHash } = item,
			ticket: SendTicketInsert = {
				...request,
				...credential,
				credentialKind: CHANNELS[snapshot.kind].credentialKind,
				outboxId: item.id,
				accountId: item.accountId,
				instanceId: account.pluginInstanceId,
				epoch: snapshot.epoch,
				contentHash,
				flagsHash,
				notBefore,
				deliverBy,
				approvedHeadersSha256: render.headersSha256,
				approvedBodySha256: render.bodySha256,
			};
		(issuers[snapshot.kind] ?? insert)(tx, { ticket, snapshot, stamp });
		const attempt = apply(original.attempt, attempts, [tx, "outbox_id", item.id]);
		if (attempt?.state !== "ISSUED") throw new ProposalError();
		return Object.freeze({ kind: "claimed", attempt: attemptView(attempt) });
	}
	async function claim(request: ClaimRequest, signal: AbortSignal): Promise<ClaimResult> {
		const started = now(),
			due = write((tx) => read(tx, request));
		if ("kind" in due) return due;
		const held = hold(request, started);
		if (held) return held;
		const stamp = createClaimStamp(started.wall);
		let rendered: NativeRenderedSend;
		try {
			rendered = await render(due, stamp);
			if (!signal.aborted && !(await isAllowed(due.record))) return refusal("state");
		} catch {
			return refusal("state");
		}
		if (signal.aborted) return busy();
		return write((tx, scope) => {
			const current = read(tx, request);
			if ("kind" in current) return current;
			// Something moved while the request was built. The next try starts from what is true then.
			if (canonicalize(current) !== canonicalize(due)) return busy();
			return hold(request, started) ?? issue(tx, scope, current, rendered, stamp);
		});
	}
	function hasAttempt(outboxId: string): boolean {
		try {
			return apply(original.read, attempts, [
				(tx) => apply(original.attempt, attempts, [tx, "outbox_id", outboxId]) !== undefined,
			]) as boolean;
		} catch {
			throw new SchedulerError("SCHEDULER_STORE");
		}
	}
	return Object.freeze({
		async claim(raw: ClaimRequest, signal: AbortSignal): Promise<ClaimResult> {
			const request = capture(raw);
			if (signal.aborted) return busy();
			const result = await claim(request, signal);
			return result.kind === "refused" && result.reason === "state" && hasAttempt(request.outboxId)
				? refusal("fenced")
				: result;
		},
	});
}

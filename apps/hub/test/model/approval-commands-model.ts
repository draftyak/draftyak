import { deepStrictEqual } from "node:assert";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { Challenge, SignedEnvelope } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { Schedule } from "@draftyak/protocol/snapshot";
import fc from "fast-check";
import type { NativeAccounts as Accounts } from "../../src/accounts/records.ts";
import type { NativeOutboxVoidReason } from "../../src/outbox/propose.ts";
import type { PluginSendsEnd } from "../../src/outbox/void-triggers.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { Candidate } from "../outbox/propose-fixture.ts";
import type { Sends } from "../outbox/settle-fixture.ts";

requireLoopbackNetworkGuard();
const { closeFixture, envelope, fixture, native } = await import(
	"../identity/challenges-fixture.ts"
);
const { version } = await import("../outbox/claim-fixture.ts");
const { credential, gmailReceipt, move } = await import("../outbox/settle-fixture.ts");
const { sendMigrations, SLACK_CHANNEL, ticketFor } = await import("../outbox/settle-hub.ts");
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { AuthzError } = await import("../../src/authz/errors.ts");
const { pairConfirmPinScope, revokePinScope } = await import("../../src/authz/scopes.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { ChallengeError } = await import("../../src/identity/challenges.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeTickPorts } = await import("../../src/outbox/native-tick.ts");
const { expireNativeOutboxMissed } = await import("../../src/outbox/propose.ts");
const { ProposalError } = await import("../../src/outbox/propose-errors.ts");
const { settleNativeOutboxSend } = await import("../../src/outbox/settle.ts");
const { SendTicketStorage } = await import("../../src/outbox/ticket-storage.ts");
const { claimApprovedSend, readSendClaim } = await import("../../src/outbox/verifier.ts");
const { voidNativeOutboxItem, voidNativeOutboxItems } = await import("../../src/outbox/void.ts");
const { endNativeAccountSends, endNativePluginSends } = await import(
	"../../src/outbox/void-triggers.ts"
);
const { CONFIRMATION_PRESETS } = await import("@draftyak/protocol/entities/device");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { toBase64Url } = await import("@draftyak/protocol/scalars");
const { renderLocalWallTime } = await import("@draftyak/protocol/schedule");
const { signStatement } = await import("@draftyak/protocol/sign");

// The rules' own numbers, written down here so that a changed one in the hub shows. How far ahead a
// send may be proposed has its own test, so here HORIZON_MS only limits the challenge and the answer.
const MINUTE = 60_000,
	DAY = 86_400_000,
	CHALLENGE_MS = 120_000,
	PROPOSAL_MS = DAY,
	SEND_MS = 900_000,
	UNDO_MS = 10_000,
	HORIZON_MS = 30 * DAY,
	PIN_TRIES = 5;
/** How the request of a claimed item can end. The last two only follow an uncertain end. */
const ENDS = {
	sent: "SENT",
	failed: "FAILED",
	uncertain: "UNKNOWN",
	"proved later": "SENT",
	"not found later": "NEEDS_REAPPROVAL",
} as const;
type End = keyof typeof ENDS;
/** What ends all open items of an account, with the reason for the owner. */
const LOSSES = {
	"read-only account": null,
	"lost sign-in": "credential_lost",
	"revoked token": "credential_lost",
	"plugin off": "plugin_quarantined",
	"plugin replaced": "plugin_quarantined",
} as const;
type Loss = keyof typeof LOSSES;

/**
 * What can be the only thing wrong with an answer, up to the policy, and then with a request for a
 * challenge or with a proposal. After that, what can happen to an item.
 */
export const CASES = [
	"valid",
	"forged",
	"other key",
	"other item",
	"other device",
	"replayed",
	"challenge already ended",
	"before its challenge",
	"expired on the wall clock",
	"expired on the monotonic clock",
	"before its item",
	"item expired",
	"item ended",
	"item already approved",
	"same person again",
	"revoked",
	"epoch",
	"challenge of an older epoch",
	"wrong PIN",
	"PIN lock",
	"policy",
	"asked for an expired item",
	"asked for an ended item",
	"schedule too far ahead",
	"proposed by a revoked device",
	"proposed by an unconfirmed device",
	"proposed before the last change",
	"proposed without the right to send",
	"proposed after it was sent",
	"draft locked by an approved item",
	"draft locked by a scheduled item",
	"draft locked by a send",
	"draft locked by an uncertain send",
	"proposed after the right came back",
	"proposed after its send failed",
	"proposed after its send wasn't found",
	"superseded",
	"superseded with an approval",
	"old challenge deleted",
	"old used challenge kept",
	"old refused challenge kept",
	"approved after a wait",
	"approval under a strict policy",
	"approval lapsed",
	"missed",
	"schedule missed",
	"proposal expired",
	"proposal expired with an approval",
	"voided",
	"claimed",
	"claimed again",
	"claimed after its end",
	"claimed too early",
	"claimed too late",
	"claimed without its approver",
	"claimed in a later epoch",
	"ended before it began",
	"sent",
	"failed",
	"uncertain",
	"proved later",
	"not found later",
	"read-only account",
	"lost sign-in",
	"revoked token",
	"plugin off",
	"plugin replaced",
	"swept without a token",
] as const;
type Case = (typeof CASES)[number];
export type Counts = Record<Case, number>;
export const noCounts = (): Counts => Object.fromEntries(CASES.map((name) => [name, 0])) as Counts;

type How = "right" | "forged" | "other key" | "other item" | "other device" | "wrong PIN";
type State =
	| "PENDING_APPROVAL"
	| "APPROVED"
	| "SCHEDULED"
	| "SENDING"
	| "UNKNOWN"
	| "SENT"
	| "FAILED"
	| "NEEDS_REAPPROVAL"
	| "SUPERSEDED"
	| "EXPIRED"
	| "CANCELLED";
const PENDING: readonly State[] = ["PENDING_APPROVAL"],
	APPROVED: readonly State[] = ["APPROVED", "SCHEDULED"],
	OPEN: readonly State[] = [...PENDING, ...APPROVED],
	CLAIMED: readonly State[] = ["SENDING", "UNKNOWN"],
	/** Nobody can propose the draft again. */
	LIVE: readonly State[] = [...APPROVED, ...CLAIMED];
interface Plan {
	readonly schedule: number | null;
	readonly approvals: number;
	readonly expiresAt: number;
}
interface ClockMove {
	readonly to: "now" | "challenge start" | "challenge end" | "due" | "late" | "expiry";
	readonly by: number;
	readonly clocks: "both" | "wall" | "monotonic";
}
/**
 * Every call that a history makes, with positions in place of ids. The oracle answers with what has
 * to happen, and the world does it. "done" is an answer without a result.
 */
interface Calls {
	propose(draft: number, device: number, plan: Plan): unknown;
	issue(item: number, device: number): unknown;
	accept(challenge: number, peer: number, how: How): unknown;
	claim(item: number): unknown;
	/** Tells how a claimed item's request ended, and lets the item and its draft follow. */
	settle(item: number, end: End): unknown;
	missed(item: number): unknown;
	/** The sweep, which also ends an item that lost its token. */
	expired(item: number): unknown;
	void(item: number, reason: NativeOutboxVoidReason): unknown;
	/** Every open item with an approval of this device. */
	voidOf(device: number): unknown;
	/** Every open item of the draft's account. Each draft has its own account and plugin here. */
	lose(draft: number, loss: Loss): unknown;
	/** The account may send again and has a new token if it needs one. */
	regain(draft: number): unknown;
	tighten(draft: number): unknown;
	/** From the command line, or by the device itself with its PIN. */
	revoke(device: number, itself: boolean): unknown;
	/** The epoch of a restore, with a new first device that proves the PIN. */
	advance(): unknown;
	confirm(device: number, by: number): unknown;
	rows(): unknown;
}

interface Draft {
	updatedAt: number;
	strict: boolean;
	sent: boolean;
	/** Whether its account may send, got that right back once, and has a stored token. */
	allowed: boolean;
	regained: boolean;
	token: boolean;
}
interface Item extends Plan {
	readonly draft: number;
	readonly epoch: number;
	state: State;
	reason: string | null;
	updatedAt: number;
	notBefore: number | null;
	deliverBy: number | null;
	claimedAt: number | null;
	/** Whether the claim could issue a ticket, without which there is no request. */
	ticket: boolean;
}
interface Asked {
	readonly item: number;
	readonly device: number;
	readonly epoch: number;
	readonly wall: number;
	readonly mono: number;
	consumedAt: number | null;
	burnedAt: number | null;
	/** Still in the hub's memory, so that a new challenge for the same item burns it. */
	held: boolean;
	/** Deleted a day after its end. */
	removed: boolean;
}
interface Approval {
	readonly challenge: number;
	readonly acceptedAt: number;
	readonly notBefore: number | null;
	readonly deliverBy: number;
	consumedAt: number | null;
	voidedAt: number | null;
	reason: string | null;
}
interface Fault {
	readonly kind: Case;
	readonly code: string;
	/** What had passed before: a right signature spends the challenge, a right PIN ends the count. */
	readonly passed?: "signature" | "PIN";
}
function at<T>(list: readonly T[], index: number): T {
	const value = list[index];
	if (value === undefined) throw new Error("DYTEST unknown position");
	return value;
}

/** Knows only the calls and the two clocks, and never what the hub answers or stores. */
class Oracle implements Calls {
	readonly #seen: Counts;
	readonly #replayCounts: boolean;
	readonly #drafts: Draft[] = [];
	readonly #devices: { epoch: number; revoked: boolean }[];
	readonly #approvals: Approval[] = [];
	readonly items: Item[] = [];
	readonly challenges: Asked[] = [];
	#epoch: number;
	#failures = 0;
	wall: number;
	mono = 0;
	constructor(wall: number, epoch: number, seen: Counts, replayCounts: boolean) {
		this.wall = wall;
		this.#epoch = epoch;
		this.#seen = seen;
		this.#replayCounts = replayCounts;
		this.#devices = [{ epoch, revoked: false }];
	}

	propose(draft: number, device: number, { schedule, approvals, expiresAt }: Plan): string {
		this.#drafts[draft] ??= {
			updatedAt: this.wall,
			strict: false,
			sent: false,
			allowed: true,
			regained: false,
			token: true,
		};
		const known = at(this.#drafts, draft),
			mine = this.items.filter((item) => item.draft === draft),
			live = mine.find(({ state }) => LIVE.includes(state)),
			refusal = this.#refusal(device)?.kind,
			early = this.wall < known.updatedAt;
		if (refusal || early) {
			if (!(refusal && early) && !live && !known.sent && known.allowed) {
				if (early) this.#seen["proposed before the last change"]++;
				else if (refusal === "revoked") this.#seen["proposed by a revoked device"]++;
				else this.#seen["proposed by an unconfirmed device"]++;
			}
			return "PROPOSAL_STALE";
		}
		if (live) {
			if (live.state === "SENDING") this.#seen["draft locked by a send"]++;
			else if (live.state === "UNKNOWN") this.#seen["draft locked by an uncertain send"]++;
			else if (live.state === "SCHEDULED") this.#seen["draft locked by a scheduled item"]++;
			else this.#seen["draft locked by an approved item"]++;
			return "DRAFT_LOCKED";
		}
		if (!known.allowed) {
			this.#seen["proposed without the right to send"]++;
			return "POLICY_DENIED";
		}
		if (known.sent) {
			this.#seen["proposed after it was sent"]++;
			return "PROPOSAL_STALE";
		}
		for (const old of mine)
			if (PENDING.includes(old.state)) {
				const approved = this.#live(old).length > 0;
				this.#end(old, "SUPERSEDED", null, "policy");
				this.#seen[approved ? "superseded with an approval" : "superseded"]++;
			}
		const last = mine.at(-1);
		if (last?.state === "FAILED") this.#seen["proposed after its send failed"]++;
		if (last?.reason === "not_found") this.#seen["proposed after its send wasn't found"]++;
		this.items.push({
			draft,
			epoch: this.#epoch,
			approvals,
			schedule,
			expiresAt: Math.min(
				expiresAt,
				this.wall + PROPOSAL_MS,
				schedule === null ? expiresAt : schedule - UNDO_MS,
			),
			state: "PENDING_APPROVAL",
			reason: null,
			updatedAt: this.wall,
			notBefore: null,
			deliverBy: null,
			claimedAt: null,
			ticket: false,
		});
		known.updatedAt = this.wall;
		if (known.regained) this.#seen["proposed after the right came back"]++;
		return "done";
	}
	issue(item: number, device: number): string {
		for (const old of this.challenges) if (this.mono - old.mono > CHALLENGE_MS) old.held = false;
		const target = at(this.items, item),
			refusal = this.#refusal(device),
			[fault, ...others] = refusal ? [refusal] : this.#itemFaults(target);
		if (fault && others.length === 0 && this.#alone(fault.kind, target)) {
			if (fault.kind === "schedule too far ahead") this.#seen[fault.kind]++;
			if (fault.kind === "item expired") this.#seen["asked for an expired item"]++;
			if (fault.kind === "item ended") this.#seen["asked for an ended item"]++;
		}
		if (fault) return fault.code;
		for (const old of this.challenges) {
			const past = old.wall + CHALLENGE_MS < this.wall - DAY;
			if (old.consumedAt !== null || old.burnedAt !== null) {
				if (past)
					this.#seen[
						old.consumedAt === null ? "old refused challenge kept" : "old used challenge kept"
					]++;
			} else if (old.held && old.item === item && old.device === device) {
				old.held = false;
				if (!old.removed) old.burnedAt = this.wall;
			} else if (!old.removed && past) {
				old.removed = true;
				this.#seen["old challenge deleted"]++;
			}
		}
		this.challenges.push({
			item,
			device,
			epoch: this.#epoch,
			wall: this.wall,
			mono: this.mono,
			consumedAt: null,
			burnedAt: null,
			held: true,
			removed: false,
		});
		return "done";
	}
	accept(challenge: number, peer: number, how: How): string {
		const asked = at(this.challenges, challenge),
			faults = this.#faults(asked, peer, how),
			[first] = faults;
		if (!first) this.#seen.valid++;
		else if (
			faults.every(
				({ kind }) =>
					kind === first.kind ||
					// A device that isn't confirmed again has only challenges from the older epoch.
					(first.kind === "epoch" && kind === "challenge of an older epoch"),
			) &&
			this.#alone(first.kind, at(this.items, asked.item))
		)
			this.#seen[first.kind]++;
		if (first?.kind === "wrong PIN") this.#failures++;
		else if (!first || first.passed === "PIN") this.#failures = 0;
		if (first && !first.passed) return first.code;
		asked.held = false;
		if (first) asked.burnedAt = this.wall;
		else {
			asked.consumedAt = this.wall;
			this.#approve(challenge, asked);
		}
		return first?.code ?? "done";
	}
	#approve(challenge: number, asked: Asked): void {
		const item = at(this.items, asked.item),
			{ schedule } = item,
			deliverBy = (schedule ?? asked.wall) + SEND_MS;
		for (const old of this.#live(item))
			if (old.notBefore === null && old.deliverBy < this.wall + UNDO_MS) {
				Object.assign(old, { voidedAt: this.wall, reason: "missed" });
				this.#seen["approval lapsed"]++;
			}
		this.#approvals.push({
			challenge,
			acceptedAt: this.wall,
			notBefore: schedule,
			deliverBy,
			consumedAt: null,
			voidedAt: null,
			reason: null,
		});
		if (at(this.#drafts, item.draft).strict) this.#seen["approval under a strict policy"]++;
		// There is one user, so an item that needs two approvals keeps waiting for the other one.
		if (item.approvals > 1) return;
		if (schedule === null && this.wall > asked.wall) this.#seen["approved after a wait"]++;
		item.state = schedule === null ? "APPROVED" : "SCHEDULED";
		item.notBefore = schedule ?? this.wall + UNDO_MS;
		item.deliverBy = deliverBy;
		item.updatedAt = this.wall;
	}
	/** Everything that is wrong with an answer, in the order in which the hub has to find it. */
	#faults(asked: Asked, peer: number, how: How): Fault[] {
		const device = this.#refusal(peer),
			faults: Fault[] = device ? [device] : [],
			invalid = (wrong: boolean, kind: Fault["kind"]) => {
				if (wrong) faults.push({ kind, code: "CHALLENGE_INVALID" });
			},
			spent = asked.consumedAt !== null;
		invalid(peer !== asked.device, "other device");
		invalid(asked.epoch !== this.#epoch, "challenge of an older epoch");
		invalid(how === "other item", "other item");
		invalid(spent && !this.#replayCounts, "replayed");
		invalid(asked.burnedAt !== null || asked.removed, "challenge already ended");
		invalid(this.wall < asked.wall, "before its challenge");
		invalid(this.wall > asked.wall + CHALLENGE_MS, "expired on the wall clock");
		invalid(this.mono > asked.mono + CHALLENGE_MS, "expired on the monotonic clock");
		if (how === "forged" || how === "other key")
			faults.push({ kind: how, code: "SIGNATURE_INVALID", passed: "signature" });
		if (this.locked)
			faults.push({ kind: "PIN lock", code: "PIN_REFUSED/PIN_LOCKED", passed: "signature" });
		else if (how === "wrong PIN") {
			const last = this.#failures + 1 === PIN_TRIES;
			faults.push({
				kind: how,
				code: `PIN_REFUSED/${last ? "PIN_LOCKED" : "PIN_INVALID"}`,
				passed: "signature",
			});
		}
		// An accepted answer ends its item's wait, so that is no second fault of a replay.
		if (!spent)
			for (const fault of this.#itemFaults(at(this.items, asked.item), true))
				faults.push({ ...fault, passed: "PIN" });
		return faults;
	}
	/** Why an item can't be approved now. An answer also needs the policy and the item's past. */
	#itemFaults(item: Item, answered = false): Fault[] {
		const { schedule } = item,
			faults: Fault[] = [],
			stale = (wrong: boolean, kind: Fault["kind"]) => {
				if (wrong) faults.push({ kind, code: "STALE" });
			};
		stale(item.epoch !== this.#epoch, "challenge of an older epoch");
		stale(
			!PENDING.includes(item.state),
			LIVE.includes(item.state) ? "item already approved" : "item ended",
		);
		if (faults.length > 0) return faults;
		if (answered && at(this.#drafts, item.draft).strict && item.approvals < 2)
			faults.push({ kind: "policy", code: "POLICY_DENIED" });
		stale(this.wall >= item.expiresAt, "item expired");
		stale(answered && this.wall < item.updatedAt, "before its item");
		stale(schedule !== null && schedule > this.wall + HORIZON_MS, "schedule too far ahead");
		stale(
			this.#live(item).some(
				({ notBefore, deliverBy }) => notBefore !== null || deliverBy >= this.wall + UNDO_MS,
			),
			"same person again",
		);
		return faults;
	}
	/** Whether no other rule known here gives the same answer. */
	#alone(kind: Fault["kind"], item: Item): boolean {
		if (kind === "item expired") return this.#undoable(item);
		if (kind === "item ended" || kind === "item already approved")
			return this.wall < item.expiresAt;
		// Storing an approved item refuses that too. One that needs a second approval isn't stored yet.
		return kind !== "before its item" || item.approvals > 1;
	}
	/** Whether the undo time still fits before the schedule. If not, that refuses an expired item too. */
	#undoable({ schedule }: Item): boolean {
		return schedule === null || this.wall + UNDO_MS <= schedule;
	}
	#refusal(device: number): Fault | undefined {
		const { epoch, revoked } = at(this.#devices, device);
		if (revoked) return { kind: "revoked", code: "DEVICE_REFUSED/DEVICE_REVOKED" };
		if (epoch !== this.#epoch) return { kind: "epoch", code: "DEVICE_REFUSED/DEVICE_PENDING" };
		return undefined;
	}
	#live(item: Item): Approval[] {
		return this.#approvals.filter(
			({ challenge, consumedAt, voidedAt }) =>
				consumedAt === null &&
				voidedAt === null &&
				at(this.items, at(this.challenges, challenge).item) === item,
		);
	}
	#end(item: Item, state: State, reason: string | null, voided: string): void {
		const draft = at(this.#drafts, item.draft);
		item.state = state;
		item.reason = reason;
		item.updatedAt = Math.max(this.wall, item.updatedAt);
		draft.updatedAt = Math.max(this.wall, draft.updatedAt);
		for (const approval of this.#live(item)) {
			approval.voidedAt = Math.max(item.updatedAt, approval.acceptedAt);
			approval.reason = voided;
		}
	}
	/**
	 * What `claimApprovedSend` checks by itself. Its caller in the hub also asks the policy again and
	 * needs a token and a plugin that is on, so here an approved item passes without them.
	 */
	claim(index: number): string {
		const item = at(this.items, index),
			{ notBefore, deliverBy } = item,
			live = this.#live(item),
			wrong: Case[] = [];
		if (notBefore === null || deliverBy === null) return "PROPOSAL_STALE";
		if (CLAIMED.includes(item.state)) wrong.push("claimed again");
		else if (!APPROVED.includes(item.state)) wrong.push("claimed after its end");
		if (item.epoch !== this.#epoch) wrong.push("claimed in a later epoch");
		if (this.wall < notBefore) wrong.push("claimed too early");
		if (this.wall > deliverBy) wrong.push("claimed too late");
		if (live.some(({ challenge }) => this.#refusal(at(this.challenges, challenge).device)))
			wrong.push("claimed without its approver");
		const [only = "claimed", ...others] = wrong;
		if (others.length === 0) this.#seen[only]++;
		if (wrong.length > 0) return "PROPOSAL_STALE";
		item.state = "SENDING";
		item.updatedAt = Math.max(this.wall, item.updatedAt);
		item.claimedAt = item.updatedAt;
		item.ticket = this.wall < deliverBy && at(this.#drafts, item.draft).token;
		for (const approval of live) approval.consumedAt = item.claimedAt;
		return "done";
	}
	settle(index: number, end: End): string {
		const item = at(this.items, index),
			draft = at(this.#drafts, item.draft),
			state = ENDS[end];
		// A request can't end before it began. Only a later proof may come with a clock that was set back.
		if (item.state === "SENDING" && this.wall < item.updatedAt) {
			this.#seen["ended before it began"]++;
			return "PROPOSAL_STALE";
		}
		item.state = state;
		item.reason = state === "NEEDS_REAPPROVAL" ? "not_found" : null;
		item.updatedAt = Math.max(this.wall, item.updatedAt);
		if (state !== "UNKNOWN")
			draft.updatedAt = Math.max(this.wall, draft.updatedAt, item.claimedAt ?? 0);
		draft.sent = state === "SENT";
		this.#seen[end]++;
		return "done";
	}
	missed(index: number): boolean {
		const item = at(this.items, index);
		if (!APPROVED.includes(item.state) || this.wall <= (item.deliverBy ?? this.wall)) return false;
		this.#end(item, "NEEDS_REAPPROVAL", "missed", "missed");
		this.#seen[item.schedule === null ? "missed" : "schedule missed"]++;
		return true;
	}
	expired(index: number): boolean {
		const item = at(this.items, index);
		if (PENDING.includes(item.state) && this.wall >= item.expiresAt) {
			const approved = this.#live(item).length > 0;
			this.#end(item, "EXPIRED", null, "missed");
			this.#seen[approved ? "proposal expired with an approval" : "proposal expired"]++;
			return true;
		}
		// Proposed after the token was gone.
		if (!OPEN.includes(item.state) || at(this.#drafts, item.draft).token) return false;
		this.#end(item, "NEEDS_REAPPROVAL", "credential_lost", "credential_lost");
		this.#seen["swept without a token"]++;
		return true;
	}
	void(index: number, reason: string): boolean {
		const item = at(this.items, index);
		if (!OPEN.includes(item.state)) return false;
		if (this.#live(item).length > 0) this.#seen.voided++;
		this.#end(item, "NEEDS_REAPPROVAL", reason, reason);
		return true;
	}
	voidOf(device: number): number {
		const items = new Set(
			this.#approvals
				.filter(({ voidedAt }) => voidedAt === null)
				.map(({ challenge }) => at(this.challenges, challenge))
				.filter((asked) => asked.device === device)
				.map(({ item }) => item),
		);
		return [...items].filter((item) => this.void(item, "approver_revoked")).length;
	}
	lose(index: number, loss: Loss): void {
		const draft = at(this.#drafts, index),
			reason = LOSSES[loss];
		if (loss === "revoked token") {
			// Nothing is left to revoke. The sweep ends what was proposed since.
			if (!draft.token) return;
			draft.token = false;
		} else if (loss === "read-only account" || loss === "lost sign-in") draft.allowed = false;
		for (const item of this.items) {
			if (item.draft !== index || !OPEN.includes(item.state)) continue;
			if (this.#live(item).length > 0) this.#seen[loss]++;
			if (reason) this.#end(item, "NEEDS_REAPPROVAL", reason, reason);
			else this.#end(item, "CANCELLED", null, "policy");
		}
	}
	regain(draft: number): void {
		const known = at(this.#drafts, draft);
		if (!known.allowed) known.regained = true;
		Object.assign(known, { allowed: true, token: true });
	}
	tighten(draft: number): void {
		at(this.#drafts, draft).strict = true;
	}
	revoke(device: number, itself: boolean): string {
		if (itself) this.#failures = 0;
		else if (this.approvers.length === 1 && this.approvers[0] === device) return "LAST_APPROVER";
		at(this.#devices, device).revoked = true;
		return "done";
	}
	advance(): void {
		this.#epoch++;
		this.#failures = 0;
		this.#devices.push({ epoch: this.#epoch, revoked: false });
	}
	confirm(device: number): void {
		this.#failures = 0;
		at(this.#devices, device).epoch = this.#epoch;
	}
	rows(): unknown {
		const count = (field: "consumedAt" | "voidedAt") =>
			this.#approvals.filter((approval) => approval[field] !== null).length;
		return {
			epoch: this.#epoch,
			devices: this.#devices.map(({ epoch, revoked }) => ({ epoch, revoked })),
			pin: { failures: this.#failures, locked: this.locked },
			items: this.items.map(
				({ state, reason, updatedAt, notBefore, deliverBy, expiresAt, claimedAt }, index) => ({
					index,
					state,
					reason,
					updatedAt,
					notBefore,
					deliverBy,
					expiresAt,
					lock: claimedAt !== null ? "consumed" : OPEN.includes(state) ? "active" : "released",
				}),
			),
			challenges: this.challenges
				.map(({ item, device, epoch, wall, consumedAt, burnedAt, removed }, index) => ({
					index: removed ? null : index,
					item,
					device,
					epoch,
					issuedAt: wall,
					expiresAt: wall + CHALLENGE_MS,
					consumedAt,
					burnedAt,
					signed: consumedAt !== null,
					kept: true,
				}))
				.filter(({ index }) => index !== null),
			approvals: this.#approvals
				.map(({ challenge, ...approval }) => {
					const { item, device, epoch, wall } = at(this.challenges, challenge);
					return {
						index: challenge,
						item,
						device,
						epoch,
						issuedAt: wall,
						...approval,
						bound: true,
					};
				})
				.sort((a, b) => a.index - b.index),
			audited: {
				accepted: this.#approvals.length,
				consumed: count("consumedAt"),
				lapsed: count("voidedAt"),
			},
		};
	}

	/** Sets the clocks to an edge of the newest challenge or of an item, or a step away from it. */
	move({ to, by, clocks }: ClockMove, item: Item | undefined = this.due): void {
		const asked = this.challenges.at(-1),
			edge = {
				now: this.wall,
				"challenge start": asked?.wall,
				"challenge end": asked && asked.wall + CHALLENGE_MS,
				due: item?.notBefore,
				late: item?.deliverBy,
				expiry: this.items.findLast(({ state }) => PENDING.includes(state))?.expiresAt,
			}[to],
			wall = (edge ?? this.wall) + by - this.wall,
			mono = to === "challenge end" && asked ? asked.mono + CHALLENGE_MS + by - this.mono : wall;
		if (clocks !== "monotonic") this.wall += wall;
		if (clocks !== "wall") this.mono += Math.max(0, mono);
	}
	get locked(): boolean {
		return this.#failures >= PIN_TRIES;
	}
	get approvers(): number[] {
		return this.#devices.flatMap((_, device) => (this.#refusal(device) ? [] : [device]));
	}
	/** The newest device that could be confirmed again after a change of the epoch. */
	get former(): number {
		return this.#devices.findLastIndex((d) => !d.revoked && d.epoch !== this.#epoch);
	}
	/** The newest approved item of this epoch. */
	get due(): Item | undefined {
		return this.items.findLast(
			({ state, epoch }) => APPROVED.includes(state) && epoch === this.#epoch,
		);
	}
	get waiting(): boolean {
		return this.items.some((item) => this.#itemFaults(item).length === 0);
	}

	// A choice picks a useful target most of the time, the newest one first, and now and then any.
	item(choice: number, states?: readonly State[]): number {
		const asked = this.challenges.at(-1)?.item ?? -1,
			all = this.items
				.map((_, index) => index)
				.sort((a, b) => Number(b === asked) - Number(a === asked) || b - a),
			fit = all.filter((index) => {
				const item = at(this.items, index);
				return states ? states.includes(item.state) : this.#itemFaults(item).length === 0;
			}),
			from = choice === 7 || fit.length === 0 ? all : fit;
		return at(from, choice % from.length);
	}
	/** Here it is now and then one that may not act, if there is one. */
	device(choice: number): number {
		const { approvers } = this,
			refused = this.#devices.flatMap((_, i) => (approvers.includes(i) ? [] : [i])),
			from = refused.length > 0 && (choice === 7 || approvers.length === 0) ? refused : approvers;
		return at(from, choice % from.length);
	}
	asked(choice: number): number {
		return this.challenges.at(choice < 6 ? -1 : 0)?.device ?? this.device(choice);
	}
	draft(choice: number): number {
		const all = this.#drafts.map((_, draft) => draft),
			free = all.filter(
				(draft) =>
					!at(this.#drafts, draft).sent &&
					!this.items.some((item) => item.draft === draft && LIVE.includes(item.state)),
			),
			from = choice === 7 ? all : free;
		return choice < 4 || from.length === 0 ? all.length : at(from, choice % from.length);
	}
	next(device: number): number {
		return (device + 1) % this.#devices.length;
	}
}

type Row = Record<string, string | number | Uint8Array | null>;
const spareKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const nonceOf = ({ statement }: Challenge): string =>
	(JSON.parse(Buffer.from(statement, "base64url").toString()) as { nonce: string }).nonce;

interface Known {
	readonly item: number;
	readonly device: TestDevice;
	readonly challenge: Challenge;
	/** The right answer, to send the very same one again. */
	sent?: SignedEnvelope;
}
/** The hub's own services over one encrypted store. */
class World implements Calls {
	readonly f: Fixture;
	readonly #sends: Sends;
	readonly #strict: Set<string>;
	readonly #drafts: Candidate[] = [];
	/** Each draft's account has a stored token, which the ticket for a request names. */
	readonly #tokens: (string | null)[] = [];
	readonly #accounts: Accounts;
	readonly #plugins: PluginSendsEnd;
	readonly #devices: TestDevice[];
	readonly #items: { readonly id: string; readonly version: number; readonly draft: number }[] = [];
	readonly #challenges: Known[] = [];
	constructor(f: Fixture, strict: Set<string>) {
		const { store, audit, key } = f.native,
			now = () => f.time.wall,
			events = new EventLog(f.accountDatabase, now),
			ends = endNativeAccountSends(f.target),
			vault = new CredentialVault(store, audit, key, f.clock, undefined, ends);
		this.#accounts = new NativeAccounts(f.accountDatabase, events, audit, now, ends);
		this.#plugins = endNativePluginSends(f.target);
		this.f = f;
		this.#sends = { f, vault, storage: new SendTicketStorage(store, audit, vault, key, f.clock) };
		this.#strict = strict;
		this.#devices = [f.device];
	}
	static async open(): Promise<World> {
		const strict = new Set<string>(),
			f = await fixture(
				{
					id: "dytest",
					evaluate: async ({ accountId }) => ({
						kind: "require",
						approvals: strict.has(accountId) ? 2 : 1,
					}),
				},
				{},
				{ extraMigrations: sendMigrations },
			);
		// Schedules start at a full minute, so every history has to start at one too.
		f.time.wall = Math.ceil(f.time.wall / MINUTE) * MINUTE;
		return new World(f, strict);
	}
	/** Closing the hub checks its audit log. */
	close(): Promise<void> {
		this.#sends.storage.destroy();
		return closeFixture(this.f);
	}
	/** Mails and chat messages in turn. */
	propose(draft: number, device: number, { schedule, approvals, expiresAt }: Plan): void {
		const { f } = this;
		if (!this.#drafts[draft]) {
			this.#drafts[draft] = f.candidate({ channel: draft % 2 === 0 ? "email" : "chat" });
			this.#signIn(draft);
		}
		const { input } = at(this.#drafts, draft),
			id = newId(f.time.wall),
			when: Schedule =
				schedule === null
					? { kind: "now" }
					: {
							kind: "at",
							notBefore: schedule,
							zone: "UTC",
							localWallTime: renderLocalWallTime(schedule, "UTC"),
							latenessSec: 900,
							holdIfNewInbound: true,
						},
			{ epoch } = f.native.registry.currentState(),
			record = f.target.propose(at(this.#devices, device).peer, {
				...input,
				requiredApprovals: approvals,
				expiresAt,
				snapshot: { ...input.snapshot, epoch, outbox: id, schedule: when },
			});
		this.#items.push({ id, version: record.targetVersion, draft });
	}
	issue(item: number, by: number): void {
		const device = at(this.#devices, by),
			challenge = this.f.challenges.issue(device.peer, {
				kind: "approval.send.v1",
				id: at(this.#items, item).id,
				flagsAcked: [],
			});
		this.#challenges.push({ item, device, challenge });
	}
	async accept(index: number, peer: number, how: How): Promise<void> {
		const known = at(this.#challenges, index),
			sent = (how === "right" && known.sent) || this.#envelope(known, how);
		if (how === "right") known.sent = sent;
		await this.f.challenges.accept(at(this.#devices, peer).peer, "approval.send.v1", sent);
	}
	#envelope(known: Known, how: How): SignedEnvelope {
		const { item, device, challenge } = known,
			sign = (asked = challenge, changes?: object, pin?: string, privateKey = device.privateKey) =>
				envelope(this.f, asked, pin, changes as Record<string, unknown>, undefined, {
					...device,
					privateKey,
				});
		if (how === "wrong PIN") return sign(challenge, undefined, "000000");
		if (how === "other key") {
			const other = this.#devices.find((found) => found !== device);
			return sign(challenge, undefined, undefined, other?.privateKey ?? spareKey);
		}
		if (how === "other item") {
			const other = this.#challenges.findLast((found) => found.item !== item);
			return sign(other?.challenge, { nonce: nonceOf(challenge) });
		}
		const right = sign();
		if (how !== "forged") return right;
		const first = right.signature.startsWith("A") ? "B" : "A";
		return { ...right, signature: first + right.signature.slice(1) };
	}
	claim(item: number): string {
		const { f } = this,
			{ id, draft } = at(this.#items, item),
			{ ownerId, kind } = this.#ownerOf(draft),
			token = this.#tokens[draft],
			input = {
				outboxId: id,
				version: version(f, id),
				accountGeneration: f.readAccount(ownerId)?.generation ?? 0,
			};
		let claimed = false;
		try {
			f.target.write((tx, scope) => {
				const facts = readSendClaim(
					f.verifier,
					tx,
					scope,
					claimApprovedSend(f.verifier, tx, scope, input),
				);
				claimed = true;
				// At its very last moment an item can be claimed, but no ticket can be issued any more.
				if (token && f.time.wall < facts.deliverBy)
					this.#sends.storage.insertInTransaction(tx, ticketFor(facts, token, kind));
			});
			return "done";
		} catch (error) {
			// The write gives a refused ticket the same answer. It must not hide a claim that went through.
			if (claimed) return "claimed, but its ticket was refused";
			throw error;
		}
	}
	settle(item: number, end: End): void {
		const { f, storage } = this.#sends,
			{ id, draft } = at(this.#items, item),
			state = ENDS[end];
		f.target.write((tx, scope) => {
			const found = () => storage.find(tx, "outbox_id", id);
			if (found()?.state === "ISSUED")
				for (const step of ["REDEEMED", "SENDING"] as const) move(this.#sends, tx, id, step);
			const attempt = found();
			if (!attempt) throw new Error("DYTEST attempt missing");
			if (state !== "SENT") move(this.#sends, tx, id, state);
			else if (this.#ownerOf(draft).kind === "slack-token")
				storage.completeSlackSendInTransaction(tx, attempt, {
					channelId: SLACK_CHANNEL,
					ts: `${1_800_000_000 + item}.000100`,
				});
			else {
				const receipt = gmailReceipt(),
					message = { ...receipt.message, providerId: `DYTEST-message-${item}` };
				storage.completeGmailSendInTransaction(tx, attempt, { ...receipt, message });
			}
			settleNativeOutboxSend(f.target, tx, scope, id);
		});
	}
	#ownerOf(draft: number) {
		const { accountId, channel } = at(this.#drafts, draft).binding;
		return {
			ownerKind: "account",
			ownerId: accountId,
			kind: channel === "chat" ? "slack-token" : "gmail-oauth",
		} as const;
	}
	#signIn(draft: number): void {
		const { ownerId, kind } = this.#ownerOf(draft);
		this.#tokens[draft] = credential(this.#sends, ownerId, kind);
	}
	missed(item: number): boolean {
		return expireNativeOutboxMissed(this.f.target, at(this.#items, item).id);
	}
	expired(item: number): boolean {
		const { target, clock } = this.f;
		return nativeTickPorts(target, clock).pending.expire(at(this.#items, item).id);
	}
	void(item: number, reason: NativeOutboxVoidReason): boolean {
		const { target } = this.f;
		return target.write((tx, scope) =>
			voidNativeOutboxItem(target, tx, scope, at(this.#items, item).id, reason),
		);
	}
	voidOf(device: number): number {
		const { target } = this.f,
			selector = { deviceId: native.idOf(at(this.#devices, device)) };
		return target.write(
			(tx, scope) => voidNativeOutboxItems(target, tx, scope, selector, "approver_revoked").voided,
		);
	}
	lose(draft: number, loss: Loss): void {
		const { store } = this.f.native,
			{ pluginInstanceId } = at(this.#drafts, draft).account,
			token = this.#tokens[draft];
		if (loss === "read-only account") this.#change(draft, { mode: "read_only" });
		else if (loss === "lost sign-in")
			this.#change(draft, { status: "credential_lost", deletionDeadline: 4_000_000_000_000 });
		else if (loss === "plugin off") this.#plugins.switchedOff({ pluginInstanceId });
		else if (loss === "plugin replaced")
			store.write((tx) => this.#plugins.surfaceReplaced(tx, pluginInstanceId));
		else if (token) {
			const owner = this.#ownerOf(draft);
			store.write((tx) => this.#sends.vault.invalidateInTransaction(tx, token, owner, "revoke"));
			this.#tokens[draft] = null;
		}
	}
	regain(draft: number): void {
		this.#change(draft, { mode: "full", status: "active", deletionDeadline: null });
		if (!this.#tokens[draft]) this.#signIn(draft);
	}
	#change(
		draft: number,
		change: Partial<Pick<Account, "mode" | "status" | "deletionDeadline">>,
	): void {
		const { accountDatabase, native: hub } = this.f,
			{ accountId } = at(this.#drafts, draft).binding;
		accountDatabase.write((scope) => {
			const now = this.#accounts.get(scope, native.owner(hub), accountId);
			if (!now) throw new Error("DYTEST account missing");
			this.#accounts.replace(scope, { ...now.account, ...change }, now.generation);
		});
	}
	tighten(draft: number): void {
		this.#strict.add(at(this.#drafts, draft).binding.accountId);
	}
	async revoke(device: number, itself: boolean): Promise<void> {
		const { store, registry, pins } = this.f.native,
			id = native.idOf(at(this.#devices, device));
		if (!itself) return void store.write((tx) => registry.revoke(tx, id, { kind: "cli" }));
		const proof = await pins.verify(native.owner(this.f.native), native.PIN, revokePinScope(id));
		store.write((tx) => registry.revoke(tx, id, { kind: "device", id, proof }));
	}
	async advance(): Promise<void> {
		const { f } = this;
		f.native.store.write((tx) => advanceEpochForRestore(f.native.registry, tx));
		this.#devices.push(await native.bootstrap(f.native));
	}
	async confirm(device: number, by: number): Promise<void> {
		const { store, registry, pins, identity } = this.f.native,
			approver = at(this.#devices, by),
			{ transportSpkiSha256, signingKey, ...found } = at(this.#devices, device),
			nonce = toBase64Url(randomBytes(16)),
			iat = Date.now(),
			body = {
				v: 1,
				hub: identity.hid,
				epoch: registry.currentState().epoch,
				device: native.idOf(approver),
				nonce,
				iat,
				exp: iat + 30_000,
				candidate: found.id ?? "",
				role: "device",
				transportSpkiSha256,
				signingKey,
				capabilities: CONFIRMATION_PRESETS.desktop,
			},
			input = {
				approver: body.device,
				candidate: body.candidate,
				preset: "desktop" as const,
				statement: Buffer.from(canonicalize(body)),
				signature: signStatement("pair-confirm.v1", body, approver.privateKey),
			},
			scope = pairConfirmPinScope(nonce),
			proof = await pins.verify(native.owner(this.f.native), native.PIN, scope);
		store.write((tx) => registry.confirmByApprover(tx, input, proof));
	}
	/** All rows of the tables that hold an approval's authority. An unknown one is at position -1. */
	rows(): unknown {
		const { store, registry } = this.f.native,
			items = this.#items.map(({ id }) => id),
			devices = this.#devices.map(native.idOf),
			statements = this.#challenges.map(({ challenge }) => challenge.statement),
			nonces = this.#challenges.map(({ challenge }) => nonceOf(challenge));
		return store.read((db) => {
			const all = (sql: string) => db.all<Row>(`SELECT * FROM main.${sql}`),
				challenges = all("approval_challenges"),
				[pin] = all("approval_pins"),
				[authority] = all("device_authority"),
				locks = all("native_draft_locks"),
				outbox = all("outbox").map((row) => ({
					id: String(row.id),
					account: row.account_id,
					item: JSON.parse(String(row.payload)),
				})),
				byIndex = (a: { index: number }, b: { index: number }) => a.index - b.index,
				audited = (action: string) => all(`audit_events WHERE action='approval.${action}'`).length;
			return {
				epoch: authority?.epoch,
				devices: devices.map((id) => {
					const facts = registry.facts(db, id);
					return { epoch: facts?.confirmedEpoch, revoked: facts?.revoked };
				}),
				pin: { failures: pin?.failures, locked: Number(pin?.locked_until) > 0 },
				items: outbox
					.map(({ id, item }) => ({
						index: items.indexOf(id),
						state: item.state,
						reason: item.stateReason,
						updatedAt: item.updatedAt,
						notBefore: item.notBefore,
						deliverBy: item.deliverBy,
						expiresAt: item.expiresAt,
						lock: JSON.parse(
							String(locks.find(({ outbox_id }) => outbox_id === id)?.payload ?? "{}"),
						).status,
					}))
					.sort(byIndex),
				challenges: challenges
					.map((row) => {
						const index = nonces.indexOf(String(row.nonce)),
							statement = Buffer.from(row.statement as Uint8Array).toString("base64url");
						return {
							index,
							item: items.indexOf(String(row.target_id)),
							device: devices.indexOf(String(row.device_id)),
							epoch: row.epoch,
							issuedAt: row.issued_at,
							expiresAt: row.expires_at,
							consumedAt: row.consumed_at,
							burnedAt: row.burned_at,
							signed: row.signature !== null,
							kept: statement === statements[index],
						};
					})
					.sort(byIndex),
				approvals: all("approvals")
					.map((row) => {
						const item = items.indexOf(String(row.outbox_id)),
							found = outbox.find(({ id }) => id === row.outbox_id),
							asked = challenges.find(({ id }) => id === row.challenge_id);
						return {
							index: nonces.indexOf(String(asked?.nonce)),
							item,
							device: devices.indexOf(String(row.device_id)),
							epoch: row.epoch,
							issuedAt: row.iat,
							acceptedAt: row.accepted_at,
							notBefore: row.not_before,
							deliverBy: row.deliver_by,
							consumedAt: row.consumed_at,
							voidedAt: row.voided_at,
							reason: row.void_reason,
							bound:
								row.account_id === found?.account &&
								row.content_hash === found?.item.contentHash &&
								row.flags_hash === found?.item.flagsHash &&
								row.target_version === this.#items[item]?.version,
						};
					})
					.sort(byIndex),
				audited: {
					accepted: audited("accepted"),
					consumed: audited("consumed"),
					lapsed: audited("lapsed"),
				},
			};
		});
	}
}

/** One history: every call goes to the oracle and to the hub, and then all their rows are compared. */
class Run {
	readonly oracle: Oracle;
	readonly #world: World;
	readonly #start: number;
	readonly #log: string[] = [];
	constructor(world: World, seen: Counts, replayCounts: boolean) {
		const { time, native: hub } = world.f;
		this.#world = world;
		this.#start = time.wall;
		this.oracle = new Oracle(time.wall, hub.registry.currentState().epoch, seen, replayCounts);
	}
	#note(text: string): void {
		const { wall, mono } = this.oracle;
		this.#log.push(`${text} (wall ${wall - this.#start} ms, monotonic ${mono} ms)`);
	}
	/** Whether the call has to work. */
	async call(name: string, work: (hub: Calls) => unknown): Promise<boolean> {
		const expected = work(this.oracle) ?? "done";
		this.#note(`${name}: ${expected}`);
		const answer = await outcome(() => work(this.#world));
		try {
			deepStrictEqual(answer, expected);
			deepStrictEqual(this.#world.rows(), this.oracle.rows());
		} catch (error) {
			const difference = error instanceof Error ? error.message : "";
			throw new Error(
				`DYTEST the hub (+) and the oracle (-) differ after\n${this.#log.join("\n")}\n${difference}`,
			);
		}
		return expected === "done";
	}
	move(move: ClockMove, item?: Item): void {
		this.oracle.move(move, item);
		const { wall, mono } = this.oracle;
		Object.assign(this.#world.f.time, { wall, mono });
		this.#note(`clocks ${JSON.stringify(move)}`);
	}
}
async function outcome(work: () => unknown): Promise<unknown> {
	try {
		return (await work()) ?? "done";
	} catch (error) {
		if (error instanceof ChallengeError)
			return error.detail === null ? error.code : `${error.code}/${error.detail}`;
		if (error instanceof ProposalError || error instanceof AuthzError) return error.code;
		throw error;
	}
}

type Act<T> = (run: Run, given: T) => unknown;
class Command implements fc.AsyncCommand<Run, unknown> {
	readonly #text: string;
	readonly #act: Act<void>;
	constructor(text: string, act: Act<void>) {
		this.#text = text;
		this.#act = act;
	}
	check(): boolean {
		return true;
	}
	async run(run: Run): Promise<void> {
		await this.#act(run);
	}
	toString(): string {
		return this.#text;
	}
	toJSON(): string {
		return this.#text;
	}
}
const command = <T>(name: string, given: fc.Arbitrary<T>, act: Act<T>): fc.Arbitrary<Command> =>
	given.map((value) => new Command(`${name}(${JSON.stringify(value)})`, (run) => act(run, value)));
const oneOf = (...list: readonly (readonly [number, fc.Arbitrary<Command>])[]) =>
	fc.oneof(...list.map(([weight, arbitrary]) => ({ weight, arbitrary })));

const choice = fc.oneof(
		{ weight: 2, arbitrary: fc.constant(0) },
		{ weight: 3, arbitrary: fc.nat({ max: 7 }) },
	),
	edge = fc.constantFrom(1, 0, -1),
	right = fc.constant<How>("right"),
	mistake = fc.constantFrom<How[]>(
		"forged",
		"other key",
		"other item",
		"other device",
		"wrong PIN",
	),
	proposal = fc.record({
		device: choice,
		inMinutes: fc.constantFrom(0, 0, 0, 2, 3, 60, HORIZON_MS / MINUTE),
		approvals: fc.constantFrom(1, 1, 1, 1, 2),
		lifetime: fc.constantFrom(DAY, 2 * DAY, 10 * MINUTE, MINUTE),
	});
type Proposal = typeof proposal extends fc.Arbitrary<infer T> ? T : never;

function suggest(run: Run, draft: number, given: Proposal): Promise<boolean> {
	const { oracle } = run,
		{ inMinutes, approvals, lifetime } = given,
		device = oracle.device(given.device),
		minute = Math.floor(oracle.wall / MINUTE) + inMinutes,
		plan = {
			schedule: inMinutes === 0 ? null : minute * MINUTE,
			approvals,
			expiresAt: oracle.wall + lifetime,
		};
	return run.call(
		`device ${device} proposes draft ${draft} ${JSON.stringify({ inMinutes, approvals, lifetime })}`,
		(hub) => hub.propose(draft, device, plan),
	);
}
/** The position of the new challenge. */
async function askFor(run: Run, item: number, device: number): Promise<number | undefined> {
	const asked = await run.call(`device ${device} asks for item ${item}`, (hub) =>
		hub.issue(item, device),
	);
	return asked ? run.oracle.challenges.length - 1 : undefined;
}
const ask = (
	run: Run,
	given: { readonly item: number; readonly device: number },
): Promise<number | undefined> =>
	askFor(run, run.oracle.item(given.item), run.oracle.device(given.device));
async function answer(run: Run, challenge: number, how: How): Promise<void> {
	const { oracle } = run,
		{ item, device } = at(oracle.challenges, challenge),
		peer = how === "other device" ? oracle.next(device) : device,
		alone =
			how === "other device"
				? peer === device
				: how === "other item" && oracle.challenges.every((asked) => asked.item === item),
		way = alone ? "right" : how;
	await run.call(`device ${peer} answers challenge ${challenge}: ${way}`, (hub) =>
		hub.accept(challenge, peer, way),
	);
}
async function advance(run: Run): Promise<void> {
	if (!run.oracle.locked)
		await run.call("a new epoch starts with a new device", (hub) => hub.advance());
}
/** Whether there was an older device to confirm. */
async function confirm(run: Run): Promise<boolean> {
	const { approvers, former, locked } = run.oracle,
		[by] = approvers;
	if (locked || by === undefined || former < 0) return false;
	return run.call(`device ${by} confirms device ${former}`, (hub) => hub.confirm(former, by));
}
/** A new epoch in which all older devices may approve again. */
async function restore(run: Run): Promise<void> {
	await advance(run);
	while (await confirm(run));
}
/** Another device asks for the same item and answers first. */
async function overtake(run: Run): Promise<void> {
	const { approvers, challenges } = run.oracle,
		asked = challenges.at(-1),
		other = approvers.find((device) => device !== asked?.device);
	if (!asked || other === undefined) return;
	const challenge = await askFor(run, asked.item, other);
	if (challenge !== undefined) await answer(run, challenge, "right");
}
/** Makes sure that an item waits for its approval and that a device may give it. */
async function prepare(run: Run, given: Proposal): Promise<void> {
	if (run.oracle.approvers.length === 0) await advance(run);
	if (!run.oracle.waiting) await suggest(run, run.oracle.draft(0), given);
}
/** Makes sure that an item is approved, if that is possible now. */
async function approved(run: Run, given: Proposal): Promise<void> {
	if (run.oracle.due) return;
	await prepare(run, given);
	const asked = await ask(run, { item: 0, device: 0 });
	if (asked !== undefined) await answer(run, asked, "right");
}
/** The sweep looks at an item, which may have expired or have lost its ground. */
const sweepOf = (run: Run, item: number): Promise<boolean> =>
	run.call(`the sweep looks at item ${item}`, (hub) => hub.expired(item));
const clocks = (
	to: fc.Arbitrary<ClockMove["to"]>,
	by: fc.Arbitrary<number>,
	which = fc.constantFrom<ClockMove["clocks"][]>("both", "wall", "monotonic"),
): fc.Arbitrary<Command> =>
	command("clocks", fc.record({ to, by, clocks: which }), (run, move) => run.move(move));

const claimAt = (
	to: ClockMove["to"],
	between: fc.Arbitrary<Command | undefined>,
	...by: number[]
) => fc.record({ between, to: fc.constant(to), by: fc.constantFrom(...by) });

const nothing = fc.constant<Command | undefined>(undefined),
	/** Often some time has passed before, and now and then the wall clock was set back. */
	pause = fc.oneof(
		{ weight: 5, arbitrary: nothing },
		{
			weight: 3,
			arbitrary: clocks(
				fc.constant("now"),
				fc.constantFrom(1_000, 1_000, 1_000, -1, -MINUTE),
				fc.constant("both"),
			),
		},
	),
	propose = command("propose", fc.record({ draft: choice, proposal }), (run, given) =>
		suggest(run, run.oracle.draft(given.draft), given.proposal),
	),
	replace = command(
		"propose again",
		fc.record({
			item: choice,
			of: fc.constantFrom("waiting", "approved"),
			proposal,
			before: pause,
		}),
		async (run, given) => {
			const { items } = run.oracle,
				states = given.of === "waiting" ? PENDING : APPROVED,
				{ draft } = at(items, run.oracle.item(given.item, states));
			await given.before?.run(run);
			await suggest(run, draft, given.proposal);
		},
	),
	challengeEnd = clocks(fc.constant("challenge end"), fc.constantFrom(1, 1, 0)),
	challengeStart = clocks(fc.constant("challenge start"), fc.constantFrom(-1, -1, 0)),
	itemTime = clocks(fc.constantFrom("due", "late", "expiry"), edge),
	drift = clocks(
		fc.constant("now"),
		fc.constantFrom(1, -1, -MINUTE, -60 * MINUTE, UNDO_MS, MINUTE, SEND_MS, DAY + SEND_MS),
	),
	revoke = command(
		"revoke",
		fc.record({ device: choice, stopItems: fc.boolean() }),
		async (run, given) => {
			const device = run.oracle.asked(given.device),
				revoked = await run.call(`the command line revokes device ${device}`, (hub) =>
					hub.revoke(device, false),
				);
			if (!revoked) {
				if (run.oracle.locked) return;
				await run.call(`device ${device} revokes itself`, (hub) => hub.revoke(device, true));
			}
			if (given.stopItems)
				await run.call(`the items of device ${device} stop`, (hub) => hub.voidOf(device));
		},
	),
	/** An account or its plugin may no longer send. Often its draft is proposed then, and once it may. */
	lose = command(
		"lose",
		fc.record({
			item: choice,
			loss: fc.constantFrom(...(Object.keys(LOSSES) as Loss[])),
			again: fc.oneof(fc.constant(undefined), proposal),
			swept: fc.boolean(),
			regain: fc.boolean(),
		}),
		async (run, { item, loss, again, swept, regain }) => {
			const { items } = run.oracle,
				{ draft } = at(items, run.oracle.item(item, OPEN));
			await run.call(`draft ${draft} can't be sent: ${loss}`, (hub) => hub.lose(draft, loss));
			if (again && (await suggest(run, draft, again)) && swept)
				await sweepOf(run, items.length - 1);
			if (!regain) return;
			await run.call(`draft ${draft} can be sent again`, (hub) => hub.regain(draft));
			if (again) await suggest(run, draft, again);
		},
	),
	epoch = command("epoch", fc.constant({}), advance),
	restored = command("restore", fc.constant({}), restore),
	tighten = command("tighten", fc.record({ item: choice }), (run, given) => {
		const { draft } = at(run.oracle.items, run.oracle.item(given.item, PENDING));
		return run.call(`the policy asks for two approvals of draft ${draft}`, (hub) =>
			hub.tighten(draft),
		);
	}),
	stop = command(
		"void",
		fc.record({
			item: choice,
			reason: fc.constantFrom<NativeOutboxVoidReason[]>(
				"new_reply",
				"channel_changed",
				"approver_revoked",
				"credential_lost",
				"plugin_quarantined",
				"policy",
			),
		}),
		(run, { item: which, reason }) => {
			const item = run.oracle.item(which, OPEN);
			return run.call(`item ${item} stops: ${reason}`, (hub) => hub.void(item, reason));
		},
	),
	sweep = command(
		"sweep",
		fc.record({
			item: choice,
			proposal,
			to: fc.constantFrom<ClockMove["to"][]>("late", "late", "expiry"),
			by: fc.constantFrom(1, 1, 0),
		}),
		async (run, { item, proposal: given, to, by }) => {
			if (to === "late") await approved(run, given);
			run.move({ to, by, clocks: "wall" });
			const late = run.oracle.item(item, APPROVED);
			await run.call(`is item ${late} missed`, (hub) => hub.missed(late));
			await sweepOf(run, run.oracle.item(item, to === "expiry" ? PENDING : OPEN));
		},
	),
	/** A claimed item's request ends, often uncertainly. Before and after, its draft is proposed. */
	settle = command(
		"settle",
		fc.record({
			item: choice,
			proposal,
			before: pause,
			end: fc.constantFrom<End[]>("sent", "failed", "uncertain", "uncertain"),
			proof: fc.constantFrom<End[]>("proved later", "not found later"),
			times: fc.constantFrom(1, 2),
		}),
		async (run, { item: which, proposal: given, before, end, proof, times }) => {
			const { oracle } = run,
				index = oracle.item(which, CLAIMED),
				item = at(oracle.items, index);
			for (let n = 0; n < times && item.ticket && CLAIMED.includes(item.state); n++) {
				const how = item.state === "UNKNOWN" ? proof : end;
				await suggest(run, item.draft, given);
				await before?.run(run);
				await run.call(`the request of item ${index} is ${how}`, (hub) => hub.settle(index, how));
				await suggest(run, item.draft, given);
			}
		},
	),
	send = command(
		"claim",
		fc.record({
			item: choice,
			proposal,
			after: fc.oneof({ weight: 2, arbitrary: nothing }, { weight: 1, arbitrary: settle }),
			course: fc.oneof(
				{ weight: 4, arbitrary: claimAt("due", nothing, 0, 1) },
				{ weight: 2, arbitrary: claimAt("due", nothing, -1) },
				{ weight: 1, arbitrary: claimAt("late", nothing, 0) },
				{ weight: 2, arbitrary: claimAt("late", nothing, 1) },
				{ weight: 3, arbitrary: claimAt("due", revoke, 0, 1) },
				{ weight: 3, arbitrary: claimAt("due", lose, 0, 1) },
				{ weight: 3, arbitrary: claimAt("due", restored, 0, 1) },
			),
		}),
		async (run, { item: which, proposal: given, course: { between, to, by }, after }) => {
			await approved(run, given);
			// Picked before the change, because `due` knows only the items of the current epoch.
			const item = run.oracle.item(which, APPROVED);
			await between?.run(run);
			run.move({ to, by, clocks: "both" }, at(run.oracle.items, item));
			const claimed = () => run.call(`item ${item} is claimed`, (hub) => hub.claim(item));
			if (await claimed()) await claimed();
			await after?.run(run);
		},
	),
	challenge = command("challenge", fc.record({ item: choice, device: choice }), ask),
	reply = command(
		"answer",
		fc.record({ newest: choice, how: fc.oneof(right, mistake) }),
		async (run, { newest, how }) => {
			const { length } = run.oracle.challenges;
			if (length > 0) await answer(run, length - 1 - (newest % length), how);
		},
	),
	guess = command(
		"guess",
		fc.record({ item: choice, device: choice, times: fc.constantFrom(1, PIN_TRIES) }),
		async (run, { times, ...given }) => {
			for (let n = 0; n < times; n++) {
				const asked = await ask(run, given);
				if (asked === undefined) return;
				await answer(run, asked, "wrong PIN");
			}
			const asked = await ask(run, given);
			if (asked !== undefined) await answer(run, asked, "right");
		},
	),
	/** The first of two approvals lapses, or is about to, when the same person approves again. */
	renew = command(
		"renew",
		fc.record({ proposal, by: fc.constantFrom(1, 1, 0) }),
		async (run, { proposal: given, by }) => {
			const { oracle } = run,
				two: Proposal = { ...given, inMinutes: 0, approvals: 2, lifetime: DAY };
			if (!(await suggest(run, oracle.draft(0), two))) return;
			const item = oracle.items.length - 1;
			for (const wait of [0, SEND_MS - UNDO_MS + by]) {
				run.move({ to: "now", by: wait, clocks: "both" });
				const asked = await askFor(run, item, oracle.device(0));
				if (asked !== undefined) await answer(run, asked, "right");
			}
		},
	),
	change: fc.Arbitrary<Command | undefined> = oneOf(
		[4, challengeEnd],
		[2, challengeStart],
		[2, itemTime],
		[1, revoke],
		[1, epoch],
		[1, restored],
		[1, tighten],
		[1, replace],
		[1, stop],
		[2, lose],
		[2, command("overtake", fc.constant({}), overtake)],
	),
	/** A challenge and its answer, often with one mistake or with one change in between. */
	approve = command(
		"approve",
		fc.record({
			item: choice,
			device: choice,
			proposal,
			course: fc.oneof(
				{ weight: 4, arbitrary: fc.record({ between: pause, how: right }) },
				{ weight: 5, arbitrary: fc.record({ between: nothing, how: mistake }) },
				{ weight: 9, arbitrary: fc.record({ between: change, how: right }) },
				{ weight: 2, arbitrary: fc.record({ between: change, how: mistake }) },
			),
			before: pause,
			replay: fc.boolean(),
		}),
		async (run, { proposal: given, course: { between, how }, before, replay, ...target }) => {
			await prepare(run, given);
			await before?.run(run);
			const asked = await ask(run, target);
			if (asked === undefined) return;
			await between?.run(run);
			await answer(run, asked, how);
			if (replay) await answer(run, asked, "right");
		},
	);

export interface History {
	readonly approvers: number;
	readonly first: Command;
	readonly commands: Iterable<fc.AsyncCommand<Run, unknown>>;
}
const anything = oneOf(
	[36, approve],
	[8, propose],
	[3, replace],
	[4, challenge],
	[6, reply],
	[2, challengeEnd],
	[3, itemTime],
	[3, drift],
	[12, send],
	[5, settle],
	[6, sweep],
	[3, stop],
	[4, lose],
	[2, tighten],
	[1, revoke],
	[1, epoch],
	[2, command("confirm", fc.constant({}), confirm)],
	[3, guess],
	[2, renew],
);
/** Every search needs its own, because fast-check keeps the search's replay path in it. */
export const histories = (replayPath?: string): fc.Arbitrary<History> =>
	fc.record({
		approvers: fc.constantFrom(1, 2),
		first: propose,
		commands: fc.commands<Run, unknown, false>([anything], {
			maxCommands: 20,
			size: "max",
			...(replayPath === undefined ? {} : { replayPath }),
		}),
	});
/** Plays one history on a new hub. */
export async function play(
	{ approvers, first, commands }: History,
	seen: Counts,
	replayCounts = false,
): Promise<void> {
	const world = await World.open(),
		run = new Run(world, seen, replayCounts);
	let finished = false;
	try {
		if (approvers > 1) await restore(run);
		await first.run(run);
		await fc.asyncModelRun(() => ({ model: run, real: undefined }), commands);
		finished = true;
	} finally {
		await world.close().catch((error: unknown) => {
			if (finished) throw error;
		});
	}
}

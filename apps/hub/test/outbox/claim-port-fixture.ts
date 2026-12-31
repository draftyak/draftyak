import path from "node:path";
import type { SendPolicyInput } from "@draftyak/extensions";
import type { CredentialBinding, CredentialValue } from "../../src/credentials/vault.ts";
import type { SendClaimOptions } from "../../src/outbox/claim.ts";
import type { ClaimPort, ClaimRequest, ClaimResult } from "../../src/outbox/scheduler-ports.ts";
import type { StoredAttempt } from "../../src/outbox/ticket-storage.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { ApprovedItem, Kind } from "./claim-fixture.ts";

requireLoopbackNetworkGuard();
const { closeFixture, fixture } = await import("../identity/challenges-fixture.ts");
const { approveEarly, everything, setWall } = await import("./claim-fixture.ts");
const { observe, READ_1 } = await import("./scheduler-fixture.ts");
const { sha256Hex } = await import("@draftyak/protocol/hash");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { evaluateSendPolicies } = await import("../../src/extensions/policy.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const {
	expireNativeOutboxPendingForRestoreInTransaction,
	resetNativeOutboxProposalsForRestoreInTransaction,
} = await import("../../src/outbox/propose.ts");
const { NativeApprovalRestore, resetNativeApprovalStorageForRestoreInTransaction } = await import(
	"../../src/outbox/restore-approvals.ts"
);
const { checkClaimWindow, secondClock } = await import("../../src/outbox/scheduler-rules.ts");
const { resetSendTicketStorageForRestore, SendTicketStorage } = await import(
	"../../src/outbox/ticket-storage.ts"
);
const { NativeRawStore, RAW_CONTENT_MIGRATIONS } = await import("../../src/sync/raw-store.ts");

export type Channel = "email" | "chat";
type Candidate = ReturnType<Fixture["candidate"]>;
export interface ApprovalOptions extends NonNullable<Parameters<Fixture["candidate"]>[0]> {
	readonly holdIfNewInbound?: boolean;
	/** Changes what is proposed. */
	readonly prepare?: (candidate: Candidate) => Candidate["input"] | Promise<Candidate["input"]>;
}
export interface PortFixture {
	readonly f: Fixture;
	readonly options: SendClaimOptions;
	readonly port: ClaimPort;
	/** Every question to the send policy, in order. */
	readonly asked: SendPolicyInput[];
	/** The registered policy's answer. */
	answer: (input: SendPolicyInput) => unknown;
	/** Runs after that answer, while the claim still waits for it. */
	during: (() => void | Promise<void>) | undefined;
	close(): Promise<void>;
}
export interface File {
	readonly filename: string;
	readonly contentType: string;
	readonly bytes: Uint8Array;
	/** Named in the draft without its bytes in the store. */
	readonly missing?: { readonly size: number };
}

/** The answer that adds nothing to the one approval. */
export const allow = (): unknown => ({ kind: "require", approvals: 1 });
/** The hub's own services over one store. Only the policy's answer is made up. */
export async function portFixture(
	more: Readonly<Record<string, string>> = {},
): Promise<PortFixture> {
	const extraMigrations = {
			...more,
			credentials: path.resolve(import.meta.dirname, "../../src/credentials/migrations"),
			tickets: path.resolve(import.meta.dirname, "../../src/outbox/migrations"),
			rawcontent: RAW_CONTENT_MIGRATIONS,
		},
		f = await fixture(undefined, undefined, { extraMigrations }),
		{ store, audit, key, registry } = f.native,
		vault = new CredentialVault(store, audit, key),
		attempts = new SendTicketStorage(store, audit, vault, key, f.clock),
		asked: SendPolicyInput[] = [],
		policy = {
			module: "dytest",
			id: "policy",
			evaluate(input: SendPolicyInput): unknown {
				asked.push(input);
				return p.answer(input);
			},
		},
		options: SendClaimOptions = {
			store,
			target: f.target,
			verifier: f.verifier,
			revisions: f.revisions,
			accounts: f.accounts,
			vault,
			attempts,
			raw: new NativeRawStore(f.accountDatabase, f.accounts, registry, f.clock),
			database: f.accountDatabase,
			policy: {
				async evaluateSendPolicy(input) {
					const decision = await evaluateSendPolicies([policy], input, f.clock);
					await p.during?.();
					return decision;
				},
			},
			isPluginOn: () => true,
			clock: f.clock,
		},
		p: PortFixture = {
			f,
			options,
			port: createSendClaims(options),
			asked,
			answer: allow,
			during: undefined,
			async close() {
				attempts.destroy();
				await closeFixture(f);
			},
		};
	return p;
}
export const credentialOf = (item: Pick<ApprovedItem, "binding">): CredentialBinding => ({
	ownerKind: "account",
	ownerId: item.binding.accountId,
	kind: item.binding.channel === "email" ? "gmail-oauth" : "slack-token",
});
export function credential(channel: Channel, token = "DYTEST-token"): CredentialValue {
	return channel === "email"
		? {
				kind: "gmail-oauth",
				accessToken: token,
				refreshToken: "DYTEST-refresh",
				expiresAt: 4_000_000_000_000,
			}
		: { kind: "slack-token", accessToken: token, expiresAt: null };
}
/** Stores a new token for the item's account, which ends this long from now. */
export function renewToken(
	{ f, options: { vault } }: PortFixture,
	item: ApprovedItem,
	lifetimeMs: number,
): string {
	const owner = credentialOf(item),
		value = { ...credential("email"), expiresAt: Date.now() + lifetimeMs } as CredentialValue;
	return f.native.store.write((tx) => {
		const { reference } = vault.describeBindingInTransaction(tx, owner);
		vault.replaceInTransaction(tx, reference, owner, value);
		return reference;
	});
}
/** An approved item of a connected account, at the first moment at which it is due. */
export async function approved(
	p: PortFixture,
	kind: Kind,
	channel: Channel,
	{ holdIfNewInbound = true, prepare, ...options }: ApprovalOptions = {},
): Promise<ApprovedItem> {
	const item = await approveEarly(
		p.f,
		kind,
		{ ...options, channel },
		undefined,
		async (f, given) => {
			const { schedule } = given ?? {},
				candidate = f.candidate({
					...given,
					...(schedule?.kind === "at" ? { schedule: { ...schedule, holdIfNewInbound } } : {}),
				}),
				{ snapshot } = candidate.input;
			if (snapshot.kind === "chat") Object.assign(snapshot.chat, { channelId: "C0DYTEST01" });
			const input = (await prepare?.(candidate)) ?? candidate.input;
			return { ...candidate, record: f.target.propose(f.device.peer, input) };
		},
	);
	p.f.native.store.write((tx) =>
		p.options.vault.createInTransaction(tx, credentialOf(item), credential(channel)),
	);
	setWall(p.f, item.notBefore);
	return item;
}
/** Adds files to a proposed email: their bytes in the store and their facts in a new revision. */
export async function attach(
	p: PortFixture,
	{ account, binding, current, input }: Candidate,
	files: readonly File[],
): Promise<Candidate["input"]> {
	const { native, accountDatabase, revisions } = p.f,
		{ content, flags, rev } = current.revision,
		{ snapshot } = input,
		{ signal } = new AbortController(),
		attachments: {
			blobId: string;
			filename: string;
			contentType: string;
			size: number;
			sha256: string;
		}[] = [];
	if (content.channel !== "email") throw new Error("DYTEST email required");
	for (const { bytes, missing, filename, contentType } of files) {
		let blobId = newId();
		if (!missing) {
			const writer = accountDatabase.write((scope) =>
				p.options.raw.begin(scope, {
					accountId: account.id,
					generation: 1,
					pluginInstanceId: account.pluginInstanceId,
					ownerEpoch: snapshot.epoch,
					mode: account.mode,
				}),
			);
			await writer.write(bytes, signal);
			blobId = (await writer.commit(signal)).ref;
		}
		const size = missing?.size ?? bytes.byteLength;
		attachments.push({ blobId, filename, contentType, size, sha256: sha256Hex(bytes) });
	}
	const next = native.store.write((tx) =>
		revisions.appendInTransaction(tx, {
			...binding,
			expectedRev: rev,
			content: { ...content, attachments },
			flags,
			author: { kind: "owner", id: account.userId },
		}),
	);
	return {
		...input,
		expectedRev: next.revision.rev,
		snapshot: {
			...snapshot,
			attachments: attachments.map(({ blobId: _, ...facts }) => facts),
			source: { ...snapshot.source, rev: next.revision.rev, authors: next.authors },
		},
	};
}
/** What the scheduler asks for once its own check passed: the provider's time was read just now. */
export function requestFor(
	{ f }: { readonly f: Pick<Fixture, "time"> },
	item: Pick<ApprovedItem, "id" | "kind" | "binding" | "notBefore" | "deliverBy">,
	change: Partial<ClaimRequest> & { readonly providerTime?: number } = {},
): ClaimRequest {
	const { wall, mono } = f.time,
		{ providerTime = wall, ...changes } = change,
		{ accountId } = item.binding,
		times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono },
		second = item.kind === "now" ? null : observe(providerTime, times, READ_1, accountId),
		window = { notBefore: item.notBefore, deliverBy: item.deliverBy },
		check = checkClaimWindow(
			window,
			wall,
			second === null ? wall : secondClock(second, { wall, mono }, accountId),
		);
	return {
		outboxId: item.id,
		accountId,
		from: item.kind === "now" ? "APPROVED" : "SCHEDULED",
		window,
		second,
		checked: check.ok ? { early: check.early, late: check.late } : { early: wall, late: wall },
		newestInbound: null,
		...changes,
	};
}
export function claimItem(
	p: PortFixture,
	item: ApprovedItem,
	change: Parameters<typeof requestFor>[2] = {},
	port: ClaimPort = p.port,
	signal: AbortSignal = new AbortController().signal,
): Promise<ClaimResult> {
	return port.claim(requestFor(p, item, change), signal);
}
/** Claims while `change` happens during the policy's answer, and shows that the claim stored nothing. */
export async function claimDuring(
	p: PortFixture,
	item: ApprovedItem,
	change: () => unknown,
	port: ClaimPort = p.port,
	signal: AbortSignal = new AbortController().signal,
): Promise<ClaimResult> {
	let left: unknown, failure: unknown;
	p.during = async () => {
		p.during = undefined;
		try {
			await change();
		} catch (error) {
			failure = error;
		}
		left = everything(p.f);
	};
	const result = await port.claim(requestFor(p, item), signal);
	if (failure) throw failure;
	if (!left) throw new Error("DYTEST policy was not asked");
	if (!same(everything(p.f), left)) throw new Error("DYTEST refused claim changed the database");
	return result;
}
/** The same for a claim that nothing disturbs. */
export async function refused(
	p: PortFixture,
	claim: () => Promise<ClaimResult>,
): Promise<ClaimResult> {
	const before = everything(p.f),
		result = await claim();
	if (!same(everything(p.f), before)) throw new Error("DYTEST refused claim changed the database");
	return result;
}
const same = (a: unknown, b: unknown): boolean => text(a) === text(b);
const text = (value: unknown): string =>
	JSON.stringify(value, (_, cell) => (typeof cell === "bigint" ? `${cell}n` : cell));

export function attemptOf(
	{ options: { attempts } }: PortFixture,
	outboxId: string,
):
	| (ReturnType<SendClaimOptions["attempts"]["payload"]> &
			Pick<StoredAttempt, "id" | "state" | "body">)
	| undefined {
	return attempts.read((tx) => {
		const row = attempts.find(tx, "outbox_id", outboxId);
		return row && { ...attempts.payload(row), id: row.id, state: row.state, body: row.body };
	});
}
/** What a restored backup of the hub does with its messages, their sends and their approvals. */
export function restored(
	{ f, options: { attempts } }: PortFixture,
	/** Changes the backup before that. */
	first: (tx: SqlTransaction) => void = () => {},
): void {
	const { store, audit, key } = f.native,
		held = new NativeApprovalRestore(store, audit, key, f.clock);
	try {
		store.write((tx) => {
			first(tx);
			expireNativeOutboxPendingForRestoreInTransaction(f.target, tx);
			resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx);
			resetSendTicketStorageForRestore(attempts, tx);
			resetNativeApprovalStorageForRestoreInTransaction(held, tx);
		});
	} finally {
		held.destroy();
	}
}

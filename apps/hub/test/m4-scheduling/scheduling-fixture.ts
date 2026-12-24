import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { toBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { cliConfirmPinScope, pairConfirmPinScope } from "../../src/authz/scopes.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftFreeze } from "../../src/drafts/freeze.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type HubSession, nativePairingWindows } from "../../src/lifecycle/session.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { ClaimPort, ClaimRequest, ClaimResult } from "../../src/outbox/scheduler-ports.ts";
import { checkClaimWindow } from "../../src/outbox/scheduler-rules.ts";
import { SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import {
	originalSessionAdminFixture,
	pairingExchange,
} from "../identity/original-session-admin-fixture.ts";
import { native } from "../outbox/propose-fixture.ts";
import { type ExpiryFixture, expiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import { connectFakeDevice } from "../support/fake-device/harness.ts";

type Original = Awaited<ReturnType<typeof originalSessionAdminFixture>>;

const source = path.resolve(import.meta.dirname, "../../src");

export interface SchedulingFixture {
	readonly expiry: ExpiryFixture;
	readonly session: HubSession;
	/** Confirmed for read and draft only, as the bundled CLI is. */
	readonly cli: native.TestDevice;
	/** Pairs a phone: its draft grant is real, but it is never allowed to cancel. */
	pairPhone(): Promise<native.TestDevice>;
	/** Pairs another desktop, which has the same rights as the first one. */
	pairDesktop(): Promise<native.TestDevice>;
	close(): Promise<void>;
}

async function pair(original: Original): Promise<native.TestDevice> {
	const windows = await nativePairingWindows(original.originalSession);
	const opened = await windows.open(original.owner.device.peer, {
		role: "device",
		pin: native.PIN,
	});
	const { client, device } = await connectFakeDevice(original.native);
	original.clients.push(client);
	const exchange = pairingExchange(client, opened.pairingCode);
	try {
		windows.claim(device.peer, exchange.claim);
		device.id = windows.reveal(device.peer, exchange.reveal).deviceId;
		return device;
	} finally {
		exchange.claim.fill(0);
		exchange.reveal.fill(0);
	}
}

async function confirmCli(f: native.NativeFixture, client: native.TestDevice): Promise<void> {
	const id = native.idOf(client);
	const proof = await f.pins.verify(native.owner(f), native.PIN, cliConfirmPinScope(id));
	f.store.write((tx) => f.registry.confirmFromCli(tx, id, proof));
}

async function confirmDevice(
	f: native.NativeFixture,
	approver: native.TestDevice,
	client: native.TestDevice,
	preset: "desktop" | "mobile",
): Promise<void> {
	const nonce = toBase64Url(randomBytes(16));
	const now = Date.now();
	const body = {
		v: 1,
		hub: f.identity.hid,
		epoch: f.registry.currentState().epoch,
		device: native.idOf(approver),
		nonce,
		iat: now,
		exp: now + 30_000,
		candidate: native.idOf(client),
		role: "device",
		transportSpkiSha256: client.transportSpkiSha256,
		signingKey: client.signingKey,
		capabilities: CONFIRMATION_PRESETS[preset],
	};
	const proof = await f.pins.verify(native.owner(f), native.PIN, pairConfirmPinScope(nonce));
	f.store.write((tx) =>
		f.registry.confirmByApprover(
			tx,
			{
				approver: native.idOf(approver),
				candidate: native.idOf(client),
				preset,
				statement: Buffer.from(canonicalize(body)),
				signature: signStatement("pair-confirm.v1", body, approver.privateKey),
			},
			proof,
		),
	);
}

/** One real hub session with the owner's desktop and the CLI paired and confirmed. */
export async function schedulingFixture(): Promise<SchedulingFixture> {
	const original = await originalSessionAdminFixture();
	try {
		const cli = await pair(original);
		await confirmCli(original.native, cli);
		const expiry = await expiryFixture({
			host: { native: original.native, device: original.device, close: original.close },
		});
		return {
			expiry,
			session: original.originalSession,
			cli,
			async pairPhone() {
				const phone = await pair(original);
				await confirmDevice(original.native, original.device, phone, "mobile");
				return phone;
			},
			async pairDesktop() {
				const desktop = await pair(original);
				await confirmDevice(original.native, original.device, desktop, "desktop");
				return desktop;
			},
			close: () => expiry.close(),
		};
	} catch (error) {
		await original.close();
		throw error;
	}
}

/** The desktop alone on a store of its own, which can be reopened or given a fault to hit. */
export function desktopFixture(
	extraMigrations: Readonly<Record<string, string>> = {},
): Promise<ExpiryFixture> {
	return expiryFixture({
		extraMigrations: {
			...extraMigrations,
			credentials: path.join(source, "credentials/migrations"),
			tickets: path.join(source, "outbox/migrations"),
		},
	});
}

export function attempts(f: ExpiryFixture, outboxId: string): string[] {
	return f.base.native.store
		.read((db) =>
			db.all<{ state: string }>(
				"SELECT state FROM main.native_send_attempts WHERE outbox_id=? ORDER BY id",
				[outboxId],
			),
		)
		.map(({ state }) => state);
}

export function sendAudits(f: ExpiryFixture): number {
	return (
		f.base.native.store.read((db) =>
			db.get<{ n: number }>(
				"SELECT count(*) AS n FROM main.audit_events WHERE action LIKE 'send.%'",
			),
		)?.n ?? -1
	);
}

type StoredTable = "outbox" | "drafts" | "locks" | "approvals" | "attempts" | "audit" | "events";

/** Every stored row a cancellation or a claim could touch, for exact comparisons. */
export function stored(f: ExpiryFixture): Record<StoredTable, unknown[]> {
	return f.base.native.store.read((db) => ({
		outbox: db.all("SELECT * FROM main.outbox ORDER BY id"),
		drafts: db.all("SELECT * FROM main.native_drafts ORDER BY id"),
		locks: db.all("SELECT * FROM main.native_draft_locks ORDER BY id"),
		approvals: db.all("SELECT * FROM main.approvals ORDER BY id"),
		attempts: db.all("SELECT id,outbox_id,state FROM main.native_send_attempts ORDER BY id"),
		audit: db.all("SELECT * FROM main.audit_events ORDER BY seq"),
		events: db.all("SELECT * FROM main.events ORDER BY seq"),
	}));
}

export function claimRequest(f: ExpiryFixture, outboxId: string): ClaimRequest {
	const item = f.read(outboxId);
	if (!item || item.notBefore === null || item.deliverBy === null || item.state !== "SCHEDULED")
		throw new Error("Claim fixture needs a scheduled item");
	return {
		outboxId,
		accountId: item.accountId,
		from: "SCHEDULED",
		window: { notBefore: item.notBefore, deliverBy: item.deliverBy },
		second: null,
		checked: { early: item.notBefore, late: item.notBefore },
		newestInbound: null,
	};
}

// Writes the row a change of the hub's own would leave: authenticated with the same key, compared
// with the exact row it read.
function rewrite(
	f: ExpiryFixture,
	tx: SqlTransaction,
	item: NativeProposalRecord,
	change: Partial<NativeProposalRecord>,
): void {
	const key = f.base.native.key.derive("outbox");
	try {
		const row = tx.get<Record<string, string | number>>(
			"SELECT id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq,mac FROM main.outbox WHERE id=?",
			[item.id],
		);
		if (!row) throw new Error("Scheduling fixture row missing");
		const { mac, ...before } = row;
		const next = { ...item, ...change };
		const after = {
			...before,
			user_id: next.userId,
			state: next.state,
			payload: canonicalize(next),
		};
		const signed = createHmac("sha256", key)
			.update("draftyak/outbox-proposal/v1\n")
			.update(canonicalize(after))
			.digest("hex");
		const { changes } = tx.run(
			"UPDATE main.outbox SET user_id=?,state=?,payload=?,mac=? WHERE id=? AND state=? AND payload=? AND audit_seq=? AND mac=?",
			[
				after.user_id,
				after.state,
				after.payload,
				signed,
				item.id,
				before.state ?? null,
				before.payload ?? null,
				before.audit_seq ?? null,
				mac ?? null,
			],
		);
		if (changes !== 1) throw new Error("Scheduling fixture row changed");
	} finally {
		key.fill(0);
	}
}

/** Makes an item somebody else's, with everything about it still authentic. */
export function giveToAnotherOwner(f: ExpiryFixture, outboxId: string): string {
	const userId = newId(f.base.time.wall);
	f.target.write((tx) => {
		const item = f.target.get(tx, outboxId);
		if (!item) throw new Error("Scheduling fixture item missing");
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [userId, f.base.time.wall]);
		rewrite(f, tx, item, { userId, requiredUsers: [userId] });
	});
	return userId;
}

export interface ClaimHooks {
	/** The provider read that must finish before the claim's own transaction. */
	readonly read?: () => Promise<void>;
	/** Runs inside the claim's transaction once it holds the lock. */
	readonly holding?: () => void;
}

/**
 * A claim made of the parts a send has to use: the authenticated item, its approved window, the
 * draft's active lock and the one attempt row per item, all in one write transaction.
 */
export function claimPort(f: ExpiryFixture, hooks: ClaimHooks = {}): ClaimPort {
	const { store, audit, key } = f.base.native;
	const vault = new CredentialVault(store, audit, key);
	const tickets = new SendTicketStorage(store, audit, vault, key, f.base.clock);
	const freeze = new NativeDraftFreeze(f.revisions);
	return {
		async claim(request, signal): Promise<ClaimResult> {
			await hooks.read?.();
			if (signal.aborted) return { kind: "busy", retryInMs: 1_000 };
			const refused = f.target.write((tx) => {
				const item = f.target.get(tx, request.outboxId);
				if (item?.state !== request.from) return "state";
				if (item.notBefore === null || item.deliverBy === null) return "voided";
				const now = f.base.time.wall;
				const window = { notBefore: item.notBefore, deliverBy: item.deliverBy };
				if (!checkClaimWindow(window, now, now).ok) return "window";
				freeze.consumeInTransaction(tx, freeze.proofInTransaction(tx, item.binding, item.id));
				hooks.holding?.();
				// The hub has no claim yet that moves a scheduled item to SENDING.
				rewrite(f, tx, item, { state: "SENDING", updatedAt: Math.max(item.updatedAt, now) });
				const owner = {
					ownerKind: "account",
					ownerId: item.accountId,
					kind: "gmail-oauth",
				} as const;
				const credentialReference = vault.createInTransaction(tx, owner, {
					kind: owner.kind,
					accessToken: `DYTEST-${randomBytes(12).toString("hex")}`,
					refreshToken: `DYTEST-${randomBytes(12).toString("hex")}`,
					expiresAt: now + 3_600_000,
				});
				const headers: HeaderList = [["content-type", "application/json"]];
				const body = Buffer.from(JSON.stringify({ raw: "DYTEST" }));
				tickets.insertInTransaction(tx, {
					accountId: item.accountId,
					credentialReference,
					credentialGeneration: 1,
					credentialKind: owner.kind,
					epoch: item.snapshot.epoch,
					contentHash: item.contentHash,
					flagsHash: item.flagsHash,
					...window,
					outboxId: item.id,
					instanceId: newId(now),
					method: "POST",
					url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
					contentType: "application/json",
					headers,
					body,
					approvedHeadersSha256: headersSha256(headers),
					approvedBodySha256: sha256Hex(body),
				});
				return undefined;
			});
			if (refused !== undefined) return { kind: "refused", reason: refused };
			const attempt = tickets.read((tx) => tickets.find(tx, "outbox_id", request.outboxId));
			if (!attempt) throw new Error("Claim fixture attempt missing");
			return {
				kind: "claimed",
				attempt: {
					id: attempt.id,
					outboxId: attempt.outbox_id,
					ticketId: attempt.ticket_id,
					state: attempt.state,
					updatedAt: attempt.updated_at,
				},
			};
		},
	};
}

/** Moves both clocks forward, as sleep, suspend or a stopped hub does. */
export function advanceTo(f: ExpiryFixture, wall: number): void {
	if (wall < f.base.time.wall) throw new Error("Scheduling fixture clock moves forward only");
	f.base.time.mono += wall - f.base.time.wall;
	f.base.time.wall = wall;
}

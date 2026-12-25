import { randomBytes } from "node:crypto";
import path from "node:path";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { toBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { NativeAccounts } from "../../src/accounts/records.ts";
import { cliConfirmPinScope, pairConfirmPinScope } from "../../src/authz/scopes.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { EventLog } from "../../src/events/log.ts";
import { insertCandidate } from "../../src/identity/devices-rows.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type HubSession, nativePairingWindows } from "../../src/lifecycle/session.ts";
import { createSendClaims, type SendIssuer } from "../../src/outbox/claim.ts";
import type { ClaimPort, ClaimRequest } from "../../src/outbox/scheduler-ports.ts";
import { SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { SendApprovalVerifier } from "../../src/outbox/verifier.ts";
import { NativeRawStore, RAW_CONTENT_MIGRATIONS } from "../../src/sync/raw-store.ts";
import {
	originalSessionAdminFixture,
	pairingExchange,
} from "../identity/original-session-admin-fixture.ts";
import { resignItem } from "../outbox/claim-fixture.ts";
import { credential, credentialOf, requestFor } from "../outbox/claim-port-fixture.ts";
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

/** A device confirmed as the bundled CLI is, on a store that has no pairing windows. */
export async function commandLine(f: native.NativeFixture): Promise<native.TestDevice> {
	const { store, registry } = f;
	const client = await native.device(f);
	const id = newId();
	const { epoch, ownerUserId } = registry.currentState();
	store.write((tx) =>
		insertCandidate(store, tx, {
			id,
			userId: ownerUserId,
			name: "DYTEST command line",
			spkiSha256: client.transportSpkiSha256,
			approvalKey: client.signingKey,
			window: "pairing",
			epoch,
			at: Date.now(),
		}),
	);
	client.id = id;
	await confirmCli(f, client);
	return client;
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
export function desktopFixture(): Promise<ExpiryFixture> {
	return expiryFixture({
		extraMigrations: {
			credentials: path.join(source, "credentials/migrations"),
			tickets: path.join(source, "outbox/migrations"),
			rawcontent: RAW_CONTENT_MIGRATIONS,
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

/** What the scheduler asks for. The item's account gets a token, as a connected account has one. */
export function claimRequest(f: ExpiryFixture, outboxId: string): ClaimRequest {
	const item = f.read(outboxId);
	if (!item?.notBefore || !item.deliverBy) throw new Error("Claim fixture needs an approved item");
	const { notBefore, deliverBy } = item;
	const { store, audit, key } = f.base.native;
	const vault = new CredentialVault(store, audit, key);
	store.write((tx) => {
		if (!tx.get("SELECT 1 FROM main.credentials WHERE owner_id=?", [item.accountId]))
			vault.createInTransaction(tx, credentialOf(item), credential(item.binding.channel));
	});
	const { kind } = item.snapshot.schedule;
	return requestFor({ f: f.base }, { ...item, kind, notBefore, deliverBy });
}

/** Makes an item somebody else's, with everything about it still authentic. */
export function giveToAnotherOwner(f: ExpiryFixture, outboxId: string): string {
	const userId = newId(f.base.time.wall);
	const change = { userId, requiredUsers: [userId] };
	f.base.native.store.write((tx) => {
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [userId, f.base.time.wall]);
		resignItem(f.base, outboxId, (payload) => Object.assign(payload, change), tx);
	});
	return userId;
}

export interface ClaimHooks {
	/** Runs while the claim waits for the send policy, the last thing before its own write. */
	readonly read?: () => Promise<void>;
	/** Runs inside that write, once the item is on its way. */
	readonly holding?: () => void;
}

/** The hub's own claim over the fixture's store. Only the send policy's answer is made up. */
export function claimPort(f: ExpiryFixture, hooks: ClaimHooks = {}): ClaimPort {
	const { target, revisions } = f;
	const { clock } = f.base;
	const { store, audit, key, registry, authorizer, identity } = f.base.native;
	const wall = () => clock.wallMs();
	const database = new WorkDatabase(store);
	const accounts = new NativeAccounts(database, new EventLog(database, wall), audit, wall);
	const vault = new CredentialVault(store, audit, key);
	const attempts = new SendTicketStorage(store, audit, vault, key, clock);
	const issue: SendIssuer = (tx, { ticket }) => {
		hooks.holding?.();
		return attempts.insertInTransaction(tx, ticket);
	};
	const claims = createSendClaims({
		...{ store, target, revisions, accounts, vault, attempts, database, clock },
		verifier: new SendApprovalVerifier(store, audit, registry, authorizer, {
			identity,
			target,
			masterKey: key,
			clock,
		}),
		raw: new NativeRawStore(database, accounts, registry, clock),
		policy: {
			async evaluateSendPolicy() {
				await hooks.read?.();
				return { kind: "require", approvals: 1, roles: [] };
			},
		},
		isPluginOn: () => true,
		issuers: { email: issue, chat: issue },
	});
	return {
		claim(request, signal) {
			// The scheduler reads the provider's clock right before it claims.
			const { second, checked } = claimRequest(f, request.outboxId);
			return claims.claim({ ...request, second, checked }, signal);
		},
	};
}

/** Moves both clocks forward, as sleep, suspend or a stopped hub does. */
export function advanceTo(f: ExpiryFixture, wall: number): void {
	if (wall < f.base.time.wall) throw new Error("Scheduling fixture clock moves forward only");
	f.base.time.mono += wall - f.base.time.wall;
	f.base.time.wall = wall;
}

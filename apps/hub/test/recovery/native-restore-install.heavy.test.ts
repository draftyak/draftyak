import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import type { AccountReadPage } from "../../src/api/accounts.ts";
import { createNativeApiRouter } from "../../src/api/router.ts";
import { cliConfirmPinScope } from "../../src/authz/scopes.ts";
import { type CredentialBinding, CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftRevisions } from "../../src/drafts/revisions.ts";
import {
	closeNativeBackupPreparation,
	type HubSession,
	installNativeBackup,
	openHubSession,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../../src/index.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { nativeHubKeyRotation, nativePairingWindows } from "../../src/lifecycle/session.ts";
import {
	generateRecoveryCode,
	openRecoveryFile,
	RECOVERY_FILE,
} from "../../src/recovery/recovery-code.ts";
import * as native from "../authz/native-fixture.ts";
import { token } from "../credentials/helpers.ts";
import type { NativeBackupFixture } from "../identity/native-backup-fixture.ts";
import { pairingExchange } from "../identity/original-session-admin-fixture.ts";
import {
	closeSessionTransport,
	expectErased,
	listing,
	nativeBinding,
	refusal,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";
import { refusalOf } from "../m4-pairing/pairing-hub.ts";
import { connectFakeDevice } from "../support/fake-device/harness.ts";
import {
	AuthorityResetFixture,
	FULL_CHAT_ACCOUNT,
	FULL_EMAIL_ACCOUNT,
	NEW_PIN,
	OWNER,
	READ_ONLY_ACCOUNT,
} from "./authority-reset-fixture.ts";
import type { InstallChildInput, KillPoint } from "./native-install-child.ts";
import { type RestoreArtifactFacts, selectedRestoreArtifact } from "./restore-artifact-fixture.ts";
import {
	CONTENT_ROW_TABLES,
	insertReplySource,
	insertSyncedContent,
} from "./synced-content-rows.ts";

const INSTALLED = ["draftyak.db", RECOVERY_FILE, "run"];
const code = generateRecoveryCode();
const fixtures: AuthorityResetFixture[] = [];
let root = "";
let artifactFile = "";
let folders = 0;
let source: ReturnType<typeof selectedRestoreArtifact> | undefined;
let facts: RestoreArtifactFacts;
const ANSWER = newId();

const signInOf = (ownerId: string): CredentialBinding => ({
	ownerKind: "account",
	ownerId,
	kind: "gmail-oauth",
});

/** A hub with a signed-in mailbox that has synced mail and chat, and a draft that answers a mail. */
function seedSyncedHub({ session, key, clock }: NativeBackupFixture): void {
	const revisions = new NativeDraftRevisions(session.store, session.audit, key, clock);
	const vault = new CredentialVault(session.store, session.audit, key);
	try {
		session.store.write((tx) => {
			const account = tx.get<{ id: string; user_id: string }>("SELECT id,user_id FROM accounts");
			if (!account) throw new Error("DYTEST source account missing");
			vault.createInTransaction(tx, signInOf(account.id), token());
			revisions.createInTransaction(tx, {
				draftId: ANSWER,
				accountId: account.id,
				conversationId: newId(),
				channel: "email",
				author: { kind: "owner", id: account.user_id },
				content: {
					channel: "email",
					to: ["sender@example.invalid"],
					cc: [],
					bcc: [],
					subject: "Re: Synthetic original",
					body: "Synthetic reply",
					attachments: [],
				},
				flags: [],
			});
			insertReplySource(tx, ANSWER, "DYTEST-REPLY-SOURCE");
			insertSyncedContent(tx, "DYTEST-SYNCED-CONTENT");
		});
	} finally {
		vault.destroy();
		revisions.destroy();
	}
}

beforeAll(async () => {
	root = realpathSync.native(
		mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "draftyak-restore-install-")),
	);
	artifactFile = path.join(root, "backup.dyb");
	source = selectedRestoreArtifact(artifactFile, code, seedSyncedHub);
	facts = await source.ready;
});
afterAll(async () => {
	await source?.close();
	for (const fixture of fixtures) await fixture.close();
	code.fill(0);
	if (root) rmSync(root, { recursive: true });
});

const hidOf = (spki: string): string =>
	createHash("sha256").update(Buffer.from(spki, "base64url")).digest("hex");
function emptyFolder(): string {
	const folder = path.join(root, `data-${++folders}`);
	mkdirSync(folder, { mode: 0o700 });
	return folder;
}
async function restore(
	destination: string,
	from: { readonly artifactFile: string; readonly recoveryCode: Buffer },
): Promise<void> {
	const token = await prepareNativeBackup({
		artifactFile: from.artifactFile,
		destination,
		recoveryCode: from.recoveryCode,
		nativeBinding,
	});
	try {
		await resetNativeBackupAuthority(token, NEW_PIN);
		await installNativeBackup(token);
	} finally {
		await closeNativeBackupPreparation(token);
	}
}
/** Opens the folder as a hub with the key its recovery file gives for this code. */
async function opened(
	folder: string,
	recoveryCode: Buffer,
	check: (session: HubSession, key: MasterKey) => Promise<void> | void,
): Promise<void> {
	const key = openRecoveryFile(folder, recoveryCode);
	const session = await openHubSession({ folder, nativeBinding, masterKey: key });
	try {
		await check(session, key);
	} finally {
		await session.close();
	}
	expectErased(key);
}

it("opens from the recovery code alone, with the hub's identity and no device's rights", async () => {
	const { sourceAccountData, sourceDevice, sourceIdentity } = facts;
	const folder = emptyFolder();
	await restore(folder, { artifactFile, recoveryCode: code });
	expect(listing(folder)).toEqual(INSTALLED);
	const epoch = sourceIdentity.epoch + 1;

	await opened(folder, code, async (session, key) => {
		expect(session.hid).toBe(sourceIdentity.hid);
		expect(session.identity.statementKey).toBe(sourceIdentity.statementKey);
		expect(session.devices.currentState()).toEqual({
			epoch,
			bootstrapDone: false,
			ownerUserId: sourceIdentity.owner,
		});
		const account = session.store.read((db) =>
			db.get<{ account_json: string }>("SELECT account_json FROM main.accounts WHERE id=?", [
				sourceAccountData.id,
			]),
		);
		expect(JSON.parse(account?.account_json ?? "null")).toMatchObject({ mode: "read_only" });

		const transport = await sessionTransport(session, key, folder);
		const approver = (device: native.TestDevice): unknown =>
			session.store.read((db) =>
				transport.authorizer.requirePeerDevice(db, device.peer, "approve"),
			);
		try {
			// The old desktop meets the hub it pinned, which no longer takes its approvals.
			const old = await native.device(transport, sourceDevice);
			expect(() => approver(old)).toThrow("DEVICE_PENDING");
			// Bootstrap is open for one new desktop, and only the new PIN completes it.
			const desktop = await native.device(transport);
			const id = native.admit(transport, desktop);
			await expect(session.devices.bootstrap(id, sourceIdentity.pin)).rejects.toMatchObject({
				code: "PIN_INVALID",
			});
			await session.devices.bootstrap(id, NEW_PIN);
			expect(approver(desktop)).toMatchObject({
				deviceId: id,
				epoch,
				ownerUserId: sourceIdentity.owner,
			});
			expect(() => approver(old)).toThrow("DEVICE_PENDING");
		} finally {
			await closeSessionTransport(transport);
		}
	});
	await opened(folder, code, (session) => {
		expect(session.devices.currentState()).toMatchObject({ epoch, bootstrapDone: true });
	});
});

it("says that the mailbox needs a new sign-in until it has one, also after a restart", async () => {
	const { id } = facts.sourceAccountData;
	const folder = emptyFolder();
	await restore(folder, { artifactFile, recoveryCode: code });
	let desktop: native.TestDevice | undefined;
	const inOpenHub = (
		check: (page: () => unknown, session: HubSession, key: MasterKey) => void,
	): Promise<void> =>
		opened(folder, code, async (session, key) => {
			const transport = await sessionTransport(session, key, folder);
			try {
				const known = desktop !== undefined;
				const device = await native.device(transport, desktop);
				desktop = device;
				if (!known) await session.devices.bootstrap(native.admit(transport, device), NEW_PIN);
				const router = createNativeApiRouter(session);
				const read = (path: string): unknown => {
					const { status, body } = router.dispatch(device.peer, "GET", path, undefined);
					expect(status).toBe(200);
					return JSON.parse(Buffer.from(body).toString("utf8"));
				};
				const page = (): unknown => {
					const { accounts } = read("/api/v1/accounts") as AccountReadPage;
					expect(accounts.map(({ account }) => read(`/api/v1/accounts/${account.id}`))).toEqual(
						accounts,
					);
					return accounts.map(({ account, signInNeeded }) => ({
						id: account.id,
						status: account.status,
						deletionDeadline: account.deletionDeadline,
						signInNeeded,
					}));
				};
				check(page, session, key);
			} finally {
				await closeSessionTransport(transport);
			}
		});
	// The account stays on, and no date for the deletion of its mail begins to run.
	const account = { id, status: "active", deletionDeadline: null };

	await inOpenHub((page) => {
		expect(page()).toEqual([{ ...account, signInNeeded: "restored" }]);
	});
	await inOpenHub((page, { store, audit }, key) => {
		expect(page()).toEqual([{ ...account, signInNeeded: "restored" }]);
		const vault = new CredentialVault(store, audit, key);
		try {
			store.write((tx) => {
				const row = tx.get<{ id: string }>("SELECT id FROM main.credentials WHERE owner_id=?", [
					id,
				]);
				vault.replaceInTransaction(tx, row?.id ?? "", signInOf(id), token());
			});
		} finally {
			vault.destroy();
		}
		expect(page()).toEqual([{ ...account, signInNeeded: null }]);
	});
});

it("gives a computer from before the restore its access back only as a new device", async () => {
	const { sourceDevice, sourceIdentity } = facts;
	const folder = emptyFolder();
	await restore(folder, { artifactFile, recoveryCode: code });
	await opened(folder, code, async (session, key) => {
		const transport = await sessionTransport(session, key, folder);
		try {
			const desktop = await native.device(transport);
			await session.devices.bootstrap(native.admit(transport, desktop), NEW_PIN);
			const approver = await connectFakeDevice(transport, desktop);
			const windows = await nativePairingWindows(session);
			const router = createNativeApiRouter(session);
			const reads = ({ peer }: native.TestDevice): number =>
				router.dispatch(peer, "GET", "/api/v1/accounts", undefined).status;
			const pair = async (identity?: native.TestDevice) => {
				const { client, device } = await connectFakeDevice(transport, identity);
				const { pairingCode } = await windows.open(approver.device.peer, {
					role: "device",
					pin: NEW_PIN,
				});
				const { claim, reveal } = pairingExchange(client, pairingCode);
				let deviceId = "";
				const refusal = await refusalOf(() => {
					({ deviceId } = windows.claim(device.peer, claim));
					windows.reveal(device.peer, reveal);
				});
				return { device, deviceId, refusal };
			};

			const before = await pair(sourceDevice);
			expect(before.refusal).toBe("PAIR_WINDOW_CLOSED");
			expect(reads(before.device)).toBe(403);

			// A computer that forgot the hub deleted its keys, so it has new ones.
			const after = await pair();
			expect(after.refusal).toBe("NONE");
			expect(reads(after.device)).toBe(403);
			const proof = await session.pins.verify(
				sourceIdentity.owner,
				NEW_PIN,
				cliConfirmPinScope(after.deviceId),
			);
			session.store.write((tx) => session.devices.confirmFromCli(tx, after.deviceId, proof));
			expect(reads(after.device)).toBe(200);
			expect(reads(before.device)).toBe(403);
		} finally {
			await closeSessionTransport(transport);
		}
	});
});

it("keeps what a draft answers and starts with empty tables for synced mail and chat", async () => {
	const folder = emptyFolder();
	await restore(folder, { artifactFile, recoveryCode: code });
	// Without them in the image, the first open creates the tables; the second finds them there.
	for (let open = 0; open < 2; open++)
		await opened(folder, code, (session) => {
			session.store.read((db) => {
				expect(db.all("SELECT draft_id,payload FROM main.native_reply_sources")).toEqual([
					{ draft_id: ANSWER, payload: JSON.stringify({ source: "DYTEST-REPLY-SOURCE" }) },
				]);
				for (const name of CONTENT_ROW_TABLES)
					expect(db.get(`SELECT count(*) AS n FROM main.${name}`), name).toEqual({ n: 0 });
				session.audit.verify(db);
			});
		});
});

it("holds nothing approved, claimable or connected from the archive", async () => {
	const fixture = await AuthorityResetFixture.create(nativeBinding, fixtures, true, true, true);
	const { destination } = fixture;
	await restore(destination, fixture);
	expect(listing(destination)).toEqual(INSTALLED);
	await opened(destination, fixture.recoveryCode, async (session) => {
		expect(session.devices.currentState()).toMatchObject({ epoch: 2, bootstrapDone: false });
		await expect(session.pins.verify(OWNER, NEW_PIN, "restore.test")).resolves.toBeDefined();
		session.store.read((db) => {
			session.audit.verify(db);
			const column = (sql: string): unknown[] =>
				db.all<{ value: unknown }>(sql).map((row) => row.value);
			expect(
				column("SELECT DISTINCT state AS value FROM main.outbox ORDER BY state"),
				"proposals",
			).toEqual(["EXPIRED", "NEEDS_REAPPROVAL", "PENDING_APPROVAL"]);
			expect(
				column(
					"SELECT id AS value FROM main.approvals WHERE consumed_at IS NULL AND voided_at IS NULL",
				),
				"live approvals",
			).toEqual([]);
			expect(
				column("SELECT DISTINCT state AS value FROM main.native_send_attempts ORDER BY state"),
				"tickets",
			).toEqual(["EXPIRED", "FAILED", "NEEDS_REAPPROVAL", "SENT", "UNKNOWN"]);
			expect(
				column("SELECT DISTINCT status AS value FROM main.credentials"),
				"credentials",
			).toEqual(["revoked"]);
			expect(
				db
					.all<{ id: string; account_json: string }>(
						"SELECT id,account_json FROM main.accounts ORDER BY id",
					)
					.map((row) => [row.id, (JSON.parse(row.account_json) as { mode: string }).mode]),
				"accounts",
			).toEqual([
				[FULL_EMAIL_ACCOUNT, "read_only"],
				[FULL_CHAT_ACCOUNT, "read_only"],
				[READ_ONLY_ACCOUNT, "read_only"],
			]);
			expect(
				column("SELECT id AS value FROM main.devices WHERE confirmed_epoch=2"),
				"confirmed devices",
			).toEqual([]);
		});
	});
});

it("opens with the identity that a finished key rotation ended in, and its signed row", async () => {
	const fixture = await AuthorityResetFixture.create(nativeBinding, fixtures, false, false, false, {
		keyRotation: "finished",
	});
	const { before, destination, recoveryCode } = fixture;
	await restore(destination, fixture);
	await opened(destination, recoveryCode, (session) => {
		session.store.read((db) => {
			expect(db.all("SELECT * FROM main.hub_identity_rotations")).toEqual(before?.keyRotations);
			const chain = nativeHubKeyRotation(session).chain(db);
			expect(chain.map(({ newKey }) => hidOf(newKey))).toEqual([session.hid]);
		});
	});
});

it("installs no hub from a backup whose identity does not end its key rotations", async () => {
	const fixture = await AuthorityResetFixture.create(nativeBinding, fixtures, false, false, false, {
		keyRotation: "unfinished",
	});
	await expect(restore(fixture.destination, fixture)).rejects.toMatchObject({
		code: "BACKUP_RESTORE_UNAVAILABLE",
	});
	expect(listing(fixture.destination)).toEqual(["run"]);
});

/** Runs one restore in a process that kills itself after the named step. */
async function killedRestore(destination: string, point: KillPoint): Promise<void> {
	const marker = `${destination}-killed`;
	const input: InstallChildInput = {
		artifactFile,
		destination,
		nativeBinding,
		recoveryCode: code.toString("hex"),
		pin: NEW_PIN,
		point,
		marker,
	};
	const child = spawn(
		process.execPath,
		[fileURLToPath(new URL("./native-install-child.ts", import.meta.url))],
		{
			env: {
				SystemRoot: process.env.SystemRoot,
				WINDIR: process.env.WINDIR,
				TEMP: root,
				TMP: root,
				TMPDIR: root,
				NO_COLOR: "1",
			},
			stdio: ["pipe", "ignore", "inherit"],
			windowsHide: true,
		},
	);
	onTestFinished(() => {
		child.kill("SIGKILL");
	});
	const closed = once(child, "close");
	child.stdin.end(JSON.stringify(input));
	await closed;
	expect(readFileSync(marker, "utf8")).toBe(point);
}

it.each<KillPoint>(["reset", "recovery file"])(
	"is no hub when the restore is killed after the %s, and the next restore completes it",
	async (point) => {
		const folder = emptyFolder();
		await killedRestore(folder, point);
		const left = listing(folder);
		expect(left).toHaveLength(point === "reset" ? 2 : 3);
		expect(left).not.toContain("draftyak.db");
		const masterKey = new MasterKey(randomBytes(32));
		const error = await refusal(openHubSession({ folder, nativeBinding, masterKey }));
		expect(error.code).toBe("HUB_STATE_INCOMPLETE");
		expect(listing(folder)).toEqual(left);
		await restore(folder, { artifactFile, recoveryCode: code });
		expect(listing(folder)).toEqual(INSTALLED);
		await opened(folder, code, (session) => {
			expect(session.hid).toBe(facts.sourceIdentity.hid);
		});
	},
);

it("is the restored hub when the restore is killed right after the rename", async () => {
	const folder = emptyFolder();
	await killedRestore(folder, "rename");
	const left = listing(folder);
	expect(left).toEqual(expect.arrayContaining(INSTALLED));
	expect(left).toHaveLength(4);
	await expect(restore(folder, { artifactFile, recoveryCode: code })).rejects.toMatchObject({
		code: "BACKUP_RESTORE_UNAVAILABLE",
	});
	await opened(folder, code, (session) => {
		expect(session.hid).toBe(facts.sourceIdentity.hid);
		expect(session.devices.currentState()).toMatchObject({
			epoch: facts.sourceIdentity.epoch + 1,
			bootstrapDone: false,
		});
	});
});

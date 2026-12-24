import type {
	Accepted,
	Challenge,
	OperationRequest,
	SignedEnvelope,
} from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { expect } from "vitest";
import type { ChallengeService as Challenges } from "../../src/identity/challenges.ts";
import type { PendingAdminRecords } from "../../src/identity/pending-admin/records.ts";
import type { NativeFixture, TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture as AdminFixture } from "../identity/admin-operations-fixture.ts";

requireLoopbackNetworkGuard();
const native: typeof import("../authz/native-fixture.ts") = await import(
	"../authz/native-fixture.ts"
);
const { fixture: adminFixture } = await import("../identity/admin-operations-fixture.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { openNativeAdminOperation } = await import("../../src/identity/admin-operations.ts");
const { ChallengeError, ChallengeService } = await import("../../src/identity/challenges.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { createPendingAdminRecords, PENDING_ADMIN_MIGRATIONS } = await import(
	"../../src/identity/pending-admin/records.ts"
);
const { signStatement } = await import("@draftyak/protocol/sign");
const { fromBase64Url } = await import("@draftyak/protocol/scalars");
const { parseStatement } = await import("@draftyak/protocol/statements");
const { canonicalize } = await import("@draftyak/protocol/jcs");

export { native };
/** Stands in for the digits a pairing window keeps for the candidate it admitted. */
export const SAS = "123456";

export interface PendingRow {
	readonly id: string;
	readonly operation: string;
	readonly target_digest: string;
	readonly device_id: string;
	readonly user_id: string;
	readonly epoch: number;
	readonly opened_at: number;
	readonly expires_at: number;
	readonly challenge_id: string | null;
	readonly statement_digest: string | null;
	readonly consumed_at: number | null;
	readonly mac: string;
}
export interface Fixture extends AdminFixture {
	readonly records: PendingAdminRecords;
	readonly challenges: Challenges;
	/** What a hub restart would leave: the same database behind new records and challenges. */
	restart(): { readonly records: PendingAdminRecords; readonly challenges: Challenges };
	open(device?: TestDevice, accountId?: string): string;
	openPair(device: TestDevice, candidate: string, preset: ConfirmationPreset): string;
	accept(device: TestDevice, id: string, envelope: SignedEnvelope): Promise<Accepted>;
	/** A new epoch and a new approver; the first device is left waiting for confirmation. */
	succeed(): Promise<TestDevice>;
	/** `succeed`, after which the new approver confirms the first device with `preset`. */
	reconfirm(preset: ConfirmationPreset): Promise<TestDevice>;
}

export async function fixture(): Promise<Fixture> {
	const base = await adminFixture({ extraMigrations: { pendingadmin: PENDING_ADMIN_MIGRATIONS } });
	const f = base.native;
	const challengers: Challenges[] = [];
	const restart = () => {
		const records = createPendingAdminRecords({
			store: f.store,
			masterKey: f.key,
			authorizer: f.authorizer,
			clock: base.clock,
		});
		const challenges = new ChallengeService(f.store, f.audit, f.pins, f.registry, f.authorizer, {
			identity: f.identity,
			clock: base.clock,
			send: base.send,
			admin: base.operations,
			pairConfirmSas: () => SAS,
			pending: records,
		});
		challengers.push(challenges);
		return { records, challenges };
	};
	try {
		const { records, challenges } = restart();
		const openPair = (
			device: TestDevice,
			candidate: string,
			preset: ConfirmationPreset,
		): string => {
			const request: OperationRequest = { kind: "pair-confirm", ids: [candidate], preset };
			return records.open(device.peer, request, () =>
				challenges.reviewPairConfirmation(
					device.peer,
					challenges.openPairConfirmation(device.peer, request).id,
				),
			);
		};
		const succeed = (): Promise<TestDevice> => {
			f.store.write((tx) => {
				tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [native.owner(f)]);
				advanceEpochForRestore(f.registry, tx);
			});
			return native.bootstrap(f);
		};
		return {
			...base,
			records,
			challenges,
			restart,
			openPair,
			succeed,
			open(device = base.device, accountId = base.account.account.id) {
				const request: OperationRequest = { kind: "account.mode-full", ids: [accountId] };
				return records.open(device.peer, request, () =>
					openNativeAdminOperation(base.operations, device.peer, request),
				);
			},
			async accept(device, id, envelope) {
				const accepted = await challenges.accept(device.peer, "admin.v1", envelope);
				expect(accepted).toEqual({ kind: "admin.v1", id });
				records.settle(id);
				return accepted;
			},
			async reconfirm(preset) {
				const approver = await succeed();
				const id = openPair(approver, native.idOf(base.device), preset);
				const challenge = challenges.issue(approver.peer, { kind: "pair-confirm.v1", id });
				await challenges.accept(approver.peer, challenge.kind, envelope(challenge, approver));
				records.settle(id);
				return approver;
			},
			async close() {
				for (const service of challengers) service.lock();
				records.lock();
				await base.close();
			},
		};
	} catch (error) {
		for (const service of challengers) service.lock();
		await base.close();
		throw error;
	}
}

/** The device's own signature over the challenge, or over a changed copy of its statement. */
export function envelope(
	challenge: Challenge,
	device: Pick<TestDevice, "privateKey">,
	pin: string = native.PIN,
	changes?: Record<string, unknown>,
): SignedEnvelope {
	const bytes = fromBase64Url(challenge.statement);
	const statement = bytes && parseStatement(challenge.kind, bytes);
	if (!statement) throw new Error("DYTEST invalid challenge");
	const signed = { ...statement, ...changes };
	return {
		statement: changes
			? Buffer.from(canonicalize(signed)).toString("base64url")
			: challenge.statement,
		signature: signStatement(challenge.kind, signed, device.privateKey),
		pin,
	};
}
/** The same envelope with one character of its signature changed. */
export const misSigned = (signed: SignedEnvelope): SignedEnvelope => ({
	...signed,
	signature: `${signed.signature.startsWith("A") ? "B" : "A"}${signed.signature.slice(1)}`,
});
export const issueAdmin = (f: Fixture, id: string, device: TestDevice = f.device): Challenge =>
	f.challenges.issue(device.peer, { kind: "admin.v1", id });

export function row(f: { readonly native: NativeFixture }, id: string): PendingRow | undefined {
	return f.native.store.read((db) =>
		db.get<PendingRow>("SELECT * FROM main.pending_admin_operations WHERE id=?", [id]),
	);
}
export function count(f: { readonly native: NativeFixture }, table: string): number {
	return f.native.store.read(
		(db) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n ?? -1,
	);
}
/** Someone holding the database key changes the file behind the hub's back. */
export function tamper(f: { readonly native: NativeFixture }, sql: string): void {
	const raw = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		raw.exec(sql);
	} finally {
		raw.close();
	}
}

export interface Refusal {
	readonly code: string;
	readonly wire: string;
}
function described(error: unknown): Refusal {
	if (!(error instanceof ChallengeError)) throw error;
	return { code: error.code, wire: error.wire };
}
export function refusal(work: () => unknown): Refusal {
	try {
		work();
	} catch (error) {
		return described(error);
	}
	return expect.unreachable("DYTEST work was not refused");
}
export async function refusalOf(work: Promise<unknown>): Promise<Refusal> {
	try {
		await work;
	} catch (error) {
		return described(error);
	}
	return expect.unreachable("DYTEST work was not refused");
}
export const refused = (code: string, wire: string = code): Refusal => ({ code, wire });

import type { PairingWindow } from "@draftyak/protocol/device-api";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import { plainRecord } from "../../authz/decide.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import {
	appendDevicesChangedInTransaction,
	appendRecoveryChangedInTransaction,
	EventLog,
} from "../../events/log.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { MAX_WAIT_MS, type TimerClock } from "../../kernel/clock.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import { openRecoveryBytes, parseRecoveryCode } from "../../recovery/recovery-code.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import {
	type AuthorityLifetime,
	type ConfirmedDevice,
	type PairingCodeSource,
	pendingDevice,
	refuseUnlessNamed,
} from "../device-confirmation/index.ts";
import { settleDeviceListeners } from "../device-pairing/listener-changes.ts";
import { confirmForRecovery, DeviceRegistry } from "../devices.ts";
import { currentApprovers } from "../devices-rows.ts";
import type { NativePairingWindowsHandle, RecoveryWindowGrant } from "../pairing-windows.ts";
import {
	lapsed,
	RECOVERY_DELAY_MS,
	RECOVERY_LAPSE_MS,
	type RecoveryRow,
	type RecoveryRows,
} from "./rows.ts";

export type DeviceRecoveryErrorCode =
	| "RECOVERY_UNAVAILABLE"
	| "RECOVERY_CODE_INVALID"
	| "RECOVERY_NOT_STARTED"
	| "RECOVERY_WAITING"
	| "RECOVERY_WINDOW_USED";

export class DeviceRecoveryError extends Error {
	override name = "DeviceRecoveryError";
	readonly code: DeviceRecoveryErrorCode;
	constructor(code: DeviceRecoveryErrorCode) {
		super(code);
		this.code = code;
	}
}

/** What every surface shows until the recovery ends. */
export interface DeviceRecoveryStatus {
	readonly id: string;
	readonly state: "waiting" | "ready";
	readonly startedAt: number;
	/** Hub running time still to pass. Only sleep can shorten it, by at most 15 s each time. */
	readonly remainingMs: number;
	readonly lapsesAt: number;
}

/** The recovery code, a day in which an approver can stop it, and then one new approver. */
export interface NativeDeviceRecovery {
	/** Any current device; undefined when no recovery is in progress. */
	status(peer: NativeDevicePeer): DeviceRecoveryStatus | undefined;
	/** Any current approver, without a PIN. False when there was nothing to stop. */
	cancel(peer: NativeDevicePeer): boolean;
	statusFromCli(): DeviceRecoveryStatus | undefined;
	cancelFromCli(): boolean;
	/**
	 * Trusted hub surface. Only from here on can a lost last approver be revoked there. A device
	 * named with the code is revoked in the same step, or nothing starts.
	 */
	start(code: unknown, lost?: unknown): Promise<DeviceRecoveryStatus>;
	/**
	 * Trusted hub surface, once the wait is over and no approver is left to open a window: the one
	 * window in which the new device can pair. A missed one takes a new recovery, so it refuses while
	 * no address that an admin added is open. An app on the hub's own computer needs none: with
	 * `onHub` its code opens the window even then.
	 */
	openWindow(options?: { readonly onHub?: boolean }): Promise<PairingWindow>;
	/** Trusted hub surface: the code again, and a pending device whose digits were compared. */
	complete(input: unknown): Promise<ConfirmedDevice>;
	/** Continues the wait after a restart. */
	resume(): void;
}

const SAVE_MS = 5 * 60_000;

const read = HubStore.prototype.read;
const assertKey = HubStore.prototype.assertMasterKey;
const destroyKey = MasterKey.prototype.destroy;
const verifyAudit = AuditChain.prototype.verify;
const registryState = DeviceRegistry.prototype.state;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const named = (error: unknown): Error =>
	error instanceof DeviceRecoveryError ? error : refuseUnlessNamed(error);

function describe(row: RecoveryRow): DeviceRecoveryStatus {
	return Object.freeze({
		id: row.id,
		state: row.waited_ms === RECOVERY_DELAY_MS ? "ready" : "waiting",
		startedAt: row.started_at,
		remainingMs: RECOVERY_DELAY_MS - row.waited_ms,
		lapsesAt: row.started_at + RECOVERY_LAPSE_MS,
	});
}

export function createDeviceRecovery(
	lifetime: AuthorityLifetime,
	parts: {
		readonly store: HubStore;
		readonly clock: TimerClock;
		readonly rows: RecoveryRows;
		/** The authenticated recovery file; refuses when none is enrolled. */
		readonly capsule: () => Promise<Buffer>;
		readonly codeOf: PairingCodeSource;
		readonly windows: () => Pick<NativePairingWindowsHandle, "openForRecovery">;
		/** Revokes a device in one transaction with `first`, which runs before it. */
		readonly revokeAfter: (first: (tx: SqlTransaction) => void, device: string) => unknown;
	},
): {
	readonly facade: NativeDeviceRecovery;
	/** Ends a lapsed request in its own write, which a refusal afterwards can't undo. */
	readonly settle: () => void;
	readonly inProgress: (db: SqlReader) => boolean;
} {
	const { store, clock, rows, capsule, codeOf, windows, revokeAfter } = parts;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, () => clock.wallMs());
	let counting: { readonly id: string; readonly stop: AbortController } | undefined;
	let proving: Promise<unknown> = Promise.resolve();

	const epochOf = (db: SqlReader): number =>
		registryState.call(lifetime.active().devices, db).epoch;
	const stored = (db: SqlReader): RecoveryRow | undefined => rows.stored(db, epochOf(db));
	const current = (db: SqlReader): RecoveryRow | undefined =>
		rows.current(db, epochOf(db), clock.wallMs());
	const decide = <T>(work: (tx: SqlTransaction) => T): T => {
		try {
			lifetime.active();
			return database.write((scope: WorkScope) => work(database.sql(scope)));
		} catch (error) {
			throw named(error);
		}
	};
	const announce = (tx: SqlTransaction, row: RecoveryRow): void => {
		const { ownerUserId } = registryState.call(lifetime.active().devices, tx);
		if (ownerUserId === null) throw new AuthzError("NOT_BOOTSTRAPPED");
		appendRecoveryChangedInTransaction(events, tx, { userId: ownerUserId, recoveryId: row.id });
	};
	/** The request to show or stop. A lapsed one ends here, or a clock set back would revive it. */
	const settle = (check?: (db: SqlReader) => unknown): RecoveryRow | undefined => {
		try {
			lifetime.active();
			const row = read.call(store, (db: SqlReader) => {
				check?.(db);
				return stored(db);
			}) as RecoveryRow | undefined;
			if (!row || !lapsed(row, clock.wallMs())) return row;
			decide((tx) => {
				rows.end(tx, row, clock.wallMs(), "recovery.lapsed");
				announce(tx, row);
			});
			return undefined;
		} catch (error) {
			throw named(error);
		}
	};
	const show = (check?: (db: SqlReader) => unknown): DeviceRecoveryStatus | undefined => {
		const row = settle(check);
		return row && describe(row);
	};

	const save = (id: string, elapsed: number): RecoveryRow | undefined => {
		settle();
		return decide((tx) => {
			const row = stored(tx);
			if (row?.id !== id) return undefined;
			const next = rows.wait(tx, row, elapsed, clock.wallMs());
			if (next.waited_ms === RECOVERY_DELAY_MS) announce(tx, next);
			return next;
		});
	};
	const count = async (id: string, from: number, signal: AbortSignal): Promise<void> => {
		let waited = from;
		let unsaved = 0;
		let wall = clock.wallMs();
		let mono = clock.monotonicMs();
		while (waited < RECOVERY_DELAY_MS) {
			await clock.after(MAX_WAIT_MS, signal);
			const last = { wall, mono };
			wall = clock.wallMs();
			mono = clock.monotonicMs();
			// A step longer than one tick means that the computer slept.
			unsaved += Math.max(0, Math.min(wall - last.wall, mono - last.mono, MAX_WAIT_MS));
			if (unsaved < SAVE_MS && waited + unsaved < RECOVERY_DELAY_MS) continue;
			const elapsed = Math.floor(unsaved);
			let saved: RecoveryRow | undefined;
			try {
				saved = save(id, elapsed);
			} catch {
				continue;
			}
			if (!saved) return;
			waited = saved.waited_ms;
			unsaved -= elapsed;
		}
	};
	const halt = (): void => {
		counting?.stop.abort();
		counting = undefined;
	};
	const begin = (row: RecoveryRow): void => {
		if (counting?.id === row.id || row.waited_ms === RECOVERY_DELAY_MS) return;
		halt();
		const mine = { id: row.id, stop: new AbortController() };
		counting = mine;
		const signal = AbortSignal.any([lifetime.closing, mine.stop.signal]);
		const ended = (): void => {
			if (counting === mine) counting = undefined;
		};
		lifetime.track(() => count(row.id, row.waited_ms, signal)).then(ended, ended);
	};

	const prove = async (text: unknown): Promise<void> => {
		let code: Buffer | undefined;
		let file: Buffer | undefined;
		let key: MasterKey | undefined;
		try {
			code = parseRecoveryCode(text as string);
			try {
				file = await capsule();
			} catch {
				throw new DeviceRecoveryError("RECOVERY_UNAVAILABLE");
			}
			lifetime.active();
			key = openRecoveryBytes(file, code);
			assertKey.call(store, key);
		} catch (error) {
			throw error instanceof DeviceRecoveryError || error instanceof AuthzError
				? error
				: new DeviceRecoveryError("RECOVERY_CODE_INVALID");
		} finally {
			code?.fill(0);
			file?.fill(0);
			if (key) destroyKey.call(key);
		}
	};
	// The recovery file takes one reader at a time.
	const proved = (code: unknown): Promise<void> => {
		const turn = proving.then(() => prove(code));
		proving = turn.catch(() => undefined);
		return turn;
	};

	const underWay = (tx: SqlTransaction): RecoveryRow => {
		const { audit, devices } = lifetime.active();
		const { bootstrapDone, epoch } = registryState.call(devices, tx);
		if (!bootstrapDone) throw new AuthzError("NOT_BOOTSTRAPPED");
		verifyAudit.call(audit, tx);
		const running = current(tx);
		if (running) return running;
		const started = rows.start(tx, epoch, clock.wallMs());
		announce(tx, started);
		return started;
	};
	const start = async (code: unknown, lost: unknown): Promise<DeviceRecoveryStatus> => {
		if (lost !== undefined && typeof lost !== "string") throw new AuthzError("CANDIDATE_INVALID");
		await proved(code);
		let row: RecoveryRow | undefined;
		if (lost === undefined) row = decide(underWay);
		else
			revokeAfter((tx) => {
				row = underWay(tx);
			}, lost);
		if (!row) throw new AuthzError("UNAVAILABLE");
		begin(row);
		return describe(row);
	};
	const cancel = (by: (db: SqlReader) => string | undefined): boolean => {
		settle(by);
		const cancelled = decide((tx) => {
			const device = by(tx);
			const row = stored(tx);
			if (!row) return false;
			rows.end(tx, row, clock.wallMs(), "recovery.cancelled", { by: device });
			announce(tx, row);
			return true;
		});
		if (cancelled) halt();
		return cancelled;
	};
	const grantWindow: RecoveryWindowGrant = (tx) => {
		verifyAudit.call(lifetime.active().audit, tx);
		const row = current(tx);
		if (!row) throw new DeviceRecoveryError("RECOVERY_NOT_STARTED");
		if (row.waited_ms < RECOVERY_DELAY_MS) throw new DeviceRecoveryError("RECOVERY_WAITING");
		if (currentApprovers(tx, row.epoch) !== 0) throw new AuthzError("APPROVER_EXISTS");
		if (!rows.openWindow(tx, row, clock.wallMs()))
			throw new DeviceRecoveryError("RECOVERY_WINDOW_USED");
		return (db) => current(db)?.id === row.id && currentApprovers(db, row.epoch) === 0;
	};
	const openWindow = async (onHub: boolean): Promise<PairingWindow> => {
		try {
			settle();
			// Otherwise a listener whose address is gone would use the one window up for nothing.
			await settleDeviceListeners(lifetime.active());
			return await windows().openForRecovery(grantWindow, onHub);
		} catch (error) {
			throw named(error);
		}
	};
	const complete = async (raw: unknown): Promise<ConfirmedDevice> => {
		const input = plainRecord(raw, ["code", "device", "sas"]);
		if (!input) throw new AuthzError("CANDIDATE_INVALID");
		await proved(input.code);
		settle();
		const confirmed = decide((tx) => {
			const session = lifetime.active();
			verifyAudit.call(session.audit, tx);
			const row = current(tx);
			if (!row) throw new DeviceRecoveryError("RECOVERY_NOT_STARTED");
			if (row.waited_ms < RECOVERY_DELAY_MS) throw new DeviceRecoveryError("RECOVERY_WAITING");
			const shown = pendingDevice(session, tx, input.device, codeOf);
			if (input.sas !== shown.sas) throw new AuthzError("STATEMENT_MISMATCH");
			const { deviceId, ownerUserId, capabilities } = confirmForRecovery(
				session.devices,
				tx,
				shown.device,
			);
			rows.end(tx, row, clock.wallMs(), "recovery.completed", { confirmed: deviceId });
			announce(tx, row);
			appendDevicesChangedInTransaction(events, tx, { userId: ownerUserId, deviceId });
			return Object.freeze({ device: deviceId, capabilities });
		});
		halt();
		return confirmed;
	};

	const authorizer = new Authorizer(lifetime.active().devices);
	const facade: NativeDeviceRecovery = Object.freeze({
		status: (peer: NativeDevicePeer): DeviceRecoveryStatus | undefined =>
			show((db) => requirePeer.call(authorizer, db, peer, "read")),
		cancel: (peer: NativeDevicePeer): boolean =>
			cancel((db) => requirePeer.call(authorizer, db, peer, "approve").deviceId),
		statusFromCli: (): DeviceRecoveryStatus | undefined => show(),
		cancelFromCli: (): boolean => cancel(() => undefined),
		start: (code: unknown, lost?: unknown): Promise<DeviceRecoveryStatus> =>
			lifetime.track(() => start(code, lost)),
		openWindow: (options?: { readonly onHub?: boolean }): Promise<PairingWindow> =>
			lifetime.track(() => openWindow(options?.onHub === true)),
		complete: (input: unknown): Promise<ConfirmedDevice> => lifetime.track(() => complete(input)),
		resume(): void {
			const row = settle();
			if (row) begin(row);
		},
	});
	return { facade, settle, inProgress: (db) => current(db) !== undefined };
}

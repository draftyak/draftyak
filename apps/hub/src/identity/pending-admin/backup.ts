import { setImmediate as yieldTurn } from "node:timers/promises";
import {
	BACKUP_PART_BYTES,
	type BackupFile,
	type BackupPart,
	BackupPartRequest,
	checkBackupFile,
} from "@draftyak/protocol/device-api";
import { Ulid } from "@draftyak/protocol/scalars";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { MAX_WAIT_MS, nextTick, type TimerClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { type HubSession, nativeBackupFolder } from "../../lifecycle/session.ts";
import {
	type NativeBackupArtifact,
	openNativeBackupArtifacts,
} from "../../recovery/backup-artifact-native.ts";
import {
	type BackupDeliveryFile,
	writeBackupDeliveryFile,
} from "../../recovery/backup-delivery-file.ts";
import { openNativeBackupRecovery } from "../../recovery/backup-recovery.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import {
	consumeNativeBackupLease,
	type NativeBackupExecution,
	type NativeBackupOperations,
	ownsNativeBackupOperation,
	retireNativeBackupExecution,
	takeNativeBackupLease,
} from "../backup-operations.ts";
import {
	type ClockSample,
	dataCopy,
	failure,
	guard,
	refuse,
	sample,
} from "../challenges-support.ts";
import type { DeviceGrant } from "../devices.ts";

/** How long the hub keeps a file whose device asks for no other part of it. */
export const BACKUP_FILE_TTL_MS = 3_600_000;
/** By the calendar since the approval. No copy outlives this, however slowly it is fetched. */
export const BACKUP_FILE_MAX_MS = 86_400_000;

/** The one backup of the hub: made after its signed approval, for the device that signed. */
export interface BackupDeliveries {
	/** Refuses, before anyone is asked to sign, what this hub can't back up now. */
	check(peer: NativeDevicePeer): void;
	/** Refuses an approval while another backup is being made or waits for its device. */
	admit(device: string): void;
	/** Starts the file of a backup whose approval just committed; any other id is ignored. */
	start(peer: NativeDevicePeer, id: string): void;
	file(peer: NativeDevicePeer, id: string): BackupFile;
	/** `sent` tells when the answer has left, so that only one part is ever held. */
	part(
		peer: NativeDevicePeer,
		request: unknown,
		sent?: () => Promise<unknown>,
	): Promise<BackupPart>;
	/** Stops the making and deletes the file. It never fails: a rest goes at the next start. */
	close(): Promise<void>;
}
export interface BackupDeliveriesOptions {
	readonly session: HubSession;
	readonly operations: NativeBackupOperations;
	readonly authorizer: Authorizer;
	readonly clock: TimerClock;
	/**
	 * Each names the first message or approval that a restore of the hub would refuse. One call looks at
	 * a few of them, and `after` in its answer says where the next one goes on.
	 */
	readonly damaged: readonly ((tx: SqlTransaction, after: string) => Refs | undefined)[];
}

type Refs = Readonly<Record<string, string>>;
type Signer = Pick<DeviceGrant, "deviceId" | "userId" | "epoch" | "approvalKey">;
interface Delivery {
	readonly id: string;
	readonly signer: Signer;
	readonly stop: AbortController;
	/** The clocks as they were last read for this backup. */
	seen: ClockSample;
	/** By the calendar since the approval. */
	age: number;
	/** While the computer was awake, since the file was ready or gave a part. */
	idle: number;
	file?: BackupDeliveryFile;
	/** Where the next part starts. */
	next: number;
	/** The part given last. Its answer can get lost more than once, so it stays open to its device. */
	last?: number;
	/** Every byte was handed out, whether or not the device says so. */
	fetched: boolean;
	/** Ends when the part given last has left the hub. */
	turn: Promise<void>;
}

const read = HubStore.prototype.read,
	write = HubStore.prototype.write;
const append = AuditChain.prototype.append,
	verifyWhole = AuditChain.prototype.verifyWhole;
const requireKind = Authorizer.prototype.requireKind,
	requirePeerKind = Authorizer.prototype.requirePeerKind;
const same = (left: Signer, right: Signer): boolean =>
	left.deviceId === right.deviceId &&
	left.userId === right.userId &&
	left.epoch === right.epoch &&
	left.approvalKey === right.approvalKey;

export function createBackupDeliveries(options: BackupDeliveriesOptions): BackupDeliveries {
	const { session, operations, authorizer, clock, damaged } = options;
	const { store, audit } = session;
	let current: Delivery | undefined;
	let making: Promise<void> = Promise.resolve();
	let closed = false;
	let closing: Promise<void> | undefined;

	const rights = (peer: NativeDevicePeer): Signer =>
		read.call(store, (db: SqlReader) => {
			const grant = requirePeerKind.call(authorizer, db, peer, "data.backup");
			const { deviceId, userId, epoch, approvalKey } = grant;
			return Object.freeze({ deviceId, userId, epoch, approvalKey });
		}) as Signer;
	const pass = (delivery: Delivery): void => {
		const now = sample(clock),
			ran = Math.max(0, now.mono - delivery.seen.mono);
		// A clock that was set back takes nothing off: the time that ran counts instead.
		delivery.age += Math.max(ran, now.wall - delivery.seen.wall);
		// A step longer than one tick means that the computer slept.
		delivery.idle += Math.min(ran, MAX_WAIT_MS);
		delivery.seen = now;
	};
	/** Until the file goes. One that is still being made has an hour from the approval on. */
	const left = (delivery: Delivery): number => {
		pass(delivery);
		const { file, age, idle } = delivery;
		return Math.floor(
			file
				? Math.min(BACKUP_FILE_TTL_MS - idle, BACKUP_FILE_MAX_MS - age)
				: BACKUP_FILE_TTL_MS - age,
		);
	};
	/** The file is ready or a part of it leaves: its hour starts again. */
	const renew = (delivery: Delivery): void => {
		pass(delivery);
		delivery.idle = 0;
	};
	/** Time is left, and the signing device still has the rights it signed with. */
	const wanted = (delivery: Delivery): boolean => {
		try {
			return (
				left(delivery) > 0 &&
				(read.call(store, (db: SqlReader) =>
					same(
						requireKind.call(authorizer, db, delivery.signer.deviceId, "data.backup"),
						delivery.signer,
					),
				) as boolean)
			);
		} catch {
			return false;
		}
	};
	/** Ids only. The device acts when it has fetched everything; the rest is the hub's own work. */
	const record = (
		what: "made" | "fetched" | "expired" | "failed",
		id: string,
		{ device, unusable }: { device?: string; unusable?: Refs } = {},
	) => {
		const at = sample(clock).wall;
		write.call(store, (tx: SqlTransaction) => {
			const say = (action: typeof what | "unusable", refs: Refs = {}) =>
				append.call(audit, tx, {
					id: newId(at),
					at,
					action: `admin.data_backup.${action}`,
					actor: device === undefined ? { kind: "hub", id: null } : { kind: "device", id: device },
					refs: { operation: id, ...refs },
				});
			// The steps of the making check only the end of the log; the offer needs all of it to hold.
			if (what === "made") verifyWhole.call(audit, tx);
			// It is kept all the same: nothing else holds the rest of the hub's data.
			if (unusable) say("unusable", unusable);
			say(what);
		});
	};
	const note = (what: "expired" | "failed", id: string): void => {
		try {
			record(what, id);
		} catch {
			/* The file is gone in any case. */
		}
	};
	const drop = async (delivery: Delivery, why: "expired" | "failed"): Promise<void> => {
		if (current !== delivery) return;
		current = undefined;
		delivery.stop.abort();
		await delivery.file?.remove();
		// The making records its own end.
		if (delivery.file && !delivery.fetched) note(why, delivery.id);
	};
	/** Ends a file nobody may fetch any more, also when no request comes. */
	const watch = async (delivery: Delivery): Promise<void> => {
		while (current === delivery) {
			try {
				await clock.after(nextTick(0, left(delivery)), delivery.stop.signal);
				if (wanted(delivery)) continue;
			} catch {
				/* Without a clock nothing would end the file later. */
			}
			await drop(delivery, "expired");
		}
	};
	/** What a restore would refuse. Looked for in short steps, so the hub goes on answering in between. */
	const findDamaged = async (delivery: Delivery): Promise<Refs | undefined> => {
		let named: Refs | undefined;
		for (const look of damaged) {
			let after: string | undefined = "";
			while (after !== undefined) {
				const from: string = after;
				const found = write.call(store, (tx: SqlTransaction) => look(tx, from)) as Refs | undefined;
				after = found?.after;
				if (found && after === undefined) named = { ...named, ...found };
				await yieldTurn();
				if (closed || !wanted(delivery)) refuse("UNAVAILABLE");
			}
		}
		return named;
	};
	const make = async (
		delivery: Delivery,
		execution: NativeBackupExecution,
		peer: NativeDevicePeer,
	): Promise<void> => {
		let artifact: NativeBackupArtifact | undefined;
		let file: BackupDeliveryFile | undefined;
		try {
			// The answer to the approval leaves first.
			await yieldTurn();
			artifact = await openNativeBackupArtifacts(session).create(execution, peer);
			file = await writeBackupDeliveryFile(
				nativeBackupFolder(session),
				artifact.bytes(peer),
				artifact,
				delivery.stop.signal,
			);
			if (closed || !wanted(delivery)) refuse("UNAVAILABLE");
			const unusable = await findDamaged(delivery);
			record("made", delivery.id, unusable && { unusable });
			delivery.file = file;
			renew(delivery);
			void watch(delivery);
		} catch {
			if (current === delivery) current = undefined;
			await file?.remove();
			note("failed", delivery.id);
		} finally {
			await artifact?.close().catch(() => {});
			retireNativeBackupExecution(execution, session);
		}
	};
	const admit = (device: string): void => {
		if (closed || (current && (!current.file || current.signer.deviceId !== device)))
			refuse("UNAVAILABLE");
	};
	/** The caller's own file. Whatever else is asked for reads as an unknown id. */
	const find = (peer: NativeDevicePeer, id: string): Delivery => {
		if (closed) refuse("UNAVAILABLE");
		const asking = rights(peer);
		const delivery = current;
		if (!delivery || delivery.id !== id || !same(asking, delivery.signer))
			return refuse("NOT_FOUND");
		if (left(delivery) > 0) return delivery;
		void drop(delivery, "expired");
		return refuse("NOT_FOUND");
	};
	const next = async (
		delivery: Delivery,
		peer: NativeDevicePeer,
		{ id, offset }: BackupPartRequest,
	): Promise<Buffer> => {
		// Asked again after every wait: the file or the right to it may have ended meanwhile.
		const assertOwn = (): void => {
			if (find(peer, id) !== delivery) refuse("NOT_FOUND");
		};
		assertOwn();
		const { file } = delivery;
		if (!file || (offset !== delivery.next && offset !== delivery.last)) return refuse("STALE");
		if (offset === file.byteLength) {
			await drop(delivery, "expired");
			return Buffer.alloc(0);
		}
		let part: Buffer;
		try {
			part = await file.read(offset, Math.min(BACKUP_PART_BYTES, file.byteLength - offset));
		} catch {
			await drop(delivery, "failed");
			return refuse("UNAVAILABLE");
		}
		assertOwn();
		if (offset + part.byteLength === file.byteLength && !delivery.fetched) {
			record("fetched", id, { device: delivery.signer.deviceId });
			delivery.fetched = true;
		}
		delivery.last = offset;
		delivery.next = offset + part.byteLength;
		renew(delivery);
		return part;
	};

	return Object.freeze({
		check(peer: NativeDevicePeer): void {
			if (!openNativeBackupRecovery(session).enrolled()) refuse("RECOVERY_CODE_MISSING");
			admit(rights(peer).deviceId);
		},
		admit,
		start(peer: NativeDevicePeer, id: string): void {
			let execution: NativeBackupExecution | undefined;
			let backup = false;
			try {
				backup = ownsNativeBackupOperation(operations, id);
				if (!backup) return;
				// Read first: what follows checks the whole audit log, and the day counts from the approval.
				const seen = sample(clock);
				const signer = rights(peer);
				// Spent while the connection that signed is still open; from here on it is the device's.
				const spent = consumeNativeBackupLease(
					takeNativeBackupLease(operations, peer, id),
					session,
				);
				execution = spent;
				admit(signer.deviceId);
				const replaced = current ? drop(current, "expired") : undefined;
				const delivery: Delivery = {
					id,
					signer,
					stop: new AbortController(),
					seen,
					age: 0,
					idle: 0,
					next: 0,
					fetched: false,
					turn: Promise.resolve(),
				};
				current = delivery;
				making = (async () => {
					await replaced;
					await make(delivery, spent, peer);
				})();
			} catch {
				if (execution) retireNativeBackupExecution(execution, session);
				if (backup) note("failed", id);
			}
		},
		file(peer: NativeDevicePeer, id: string): BackupFile {
			return guard(() => {
				if (!Ulid.safeParse(id).success) refuse("INVALID_REQUEST");
				const delivery = find(peer, id),
					{ file } = delivery,
					device = delivery.signer.deviceId;
				const answer: BackupFile = file
					? {
							state: "ready",
							id,
							device,
							byteLength: file.byteLength,
							sha256: file.sha256,
							remainingMs: left(delivery),
						}
					: { state: "preparing", id, device };
				if (!checkBackupFile(answer, { operation: id, device })) refuse("UNAVAILABLE");
				return Object.freeze(answer);
			});
		},
		async part(
			peer: NativeDevicePeer,
			raw: unknown,
			sent?: () => Promise<unknown>,
		): Promise<BackupPart> {
			try {
				const parsed = BackupPartRequest.safeParse(dataCopy(raw));
				if (!parsed.success) return refuse("INVALID_REQUEST");
				const { id, offset } = parsed.data;
				const delivery = find(peer, id),
					before = delivery.turn,
					turn = Promise.withResolvers<void>();
				delivery.turn = turn.promise;
				let given = false;
				try {
					await before;
					const part = await next(delivery, peer, parsed.data);
					given = true;
					return Object.freeze({ id, offset, data: part.toString("base64url") });
				} finally {
					const done = (): void => turn.resolve();
					if (given && sent) void sent().then(done, done);
					else done();
				}
			} catch (error) {
				throw failure(error);
			}
		},
		close(): Promise<void> {
			closed = true;
			closing ??= (async () => {
				current?.stop.abort();
				if (current?.file) await drop(current, "expired");
				await making;
			})();
			return closing;
		},
	});
}

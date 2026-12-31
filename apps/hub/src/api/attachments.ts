import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { attachmentInWorker } from "@draftyak/content";
import {
	ATTACHMENT_MAX_BYTES,
	ATTACHMENT_PART_BYTES,
	type AttachmentPart,
	type AttachmentPartRequest,
} from "@draftyak/protocol/device-api";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { nextTick, type TimerClock } from "../kernel/clock.ts";
import { type HubSession, nativeMailServices } from "../lifecycle/session.ts";
import { NativeRawStore, type RawContentSlice } from "../sync/raw-store.ts";
import { createNativeMailReads, type MailAttachmentSource, MailReadError } from "./mail.ts";

/** How long the hub keeps an unpacked file that nobody asks for a part of. */
export const ATTACHMENT_IDLE_MS = 60_000;
/** The most bytes and files that are kept at once; the one asked for longest ago goes first. */
export const ATTACHMENT_KEPT_BYTES: number = 2 * ATTACHMENT_MAX_BYTES;
export const ATTACHMENT_KEPT_FILES = 16;
/** Files are unpacked one after the other. With this many in the line, the next one is refused. */
export const ATTACHMENT_WAITING = 8;
/** The most requests that wait for a file at once, for one file or for several. */
export const ATTACHMENT_ASKING = 32;

/** The files of the owner's stored mail, in the parts of the device contract. */
export interface NativeAttachments {
	/** Undefined for a message or a file that this device can't know, and for an offset past the end. */
	part(peer: NativeDevicePeer, request: AttachmentPartRequest): Promise<AttachmentPart | undefined>;
	/** Wipes each kept file whose mail or account is gone, or whose time is over. */
	recheck(): void;
	close(): Promise<void>;
}

interface Kept {
	readonly source: MailAttachmentSource;
	readonly bytes: Buffer;
	usedAt: number;
}

/** A transaction here writes even when it only reads, so each one takes several slices. */
const SLICES_AT_ONCE = 16;

const write = WorkDatabase.prototype.write;
const readStored = NativeRawStore.prototype.read;
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function unavailable(): never {
	throw new MailReadError("UNAVAILABLE");
}

export function createNativeAttachments(
	session: HubSession,
	clock: TimerClock,
	keptBytes: number = ATTACHMENT_KEPT_BYTES,
): NativeAttachments {
	const reads = createNativeMailReads(session);
	const stop = new AbortController();
	/** In the order of their last use. */
	const kept = new Map<string, Kept>();
	const unpacking = new Map<string, Promise<void>>();
	let line: Promise<void> = Promise.resolve();
	let asking = 0;
	let watching = false;

	const wipe = (name: string, { bytes }: Kept): void => {
		kept.delete(name);
		bytes.fill(0);
	};
	const left = ({ usedAt }: Kept): number => ATTACHMENT_IDLE_MS - (clock.monotonicMs() - usedAt);
	const recheck = (): void => {
		for (const [name, file] of [...kept])
			if (stop.signal.aborted || !(left(file) > 0) || !reads.holdsSource(file.source))
				wipe(name, file);
	};
	/** Ends each file at its time, also when no request comes. */
	const watch = async (): Promise<void> => {
		if (watching) return;
		watching = true;
		try {
			while (kept.size > 0) {
				await clock.after(nextTick(0, Math.min(...[...kept.values()].map(left))), stop.signal);
				recheck();
			}
		} catch {
			// Without a clock nothing would end them later.
			for (const [name, file] of [...kept]) wipe(name, file);
		} finally {
			watching = false;
		}
	};
	const keep = (name: string, file: Kept): void => {
		let bytes = file.bytes.byteLength;
		for (const other of kept.values()) bytes += other.bytes.byteLength;
		for (const [oldest, other] of [...kept]) {
			if (bytes <= keptBytes && kept.size < ATTACHMENT_KEPT_FILES) break;
			bytes -= other.bytes.byteLength;
			wipe(oldest, other);
		}
		kept.set(name, file);
		void watch();
	};

	const readMail = async (source: MailAttachmentSource): Promise<Uint8Array> => {
		const { database, raw } = nativeMailServices(session);
		const mail = new Uint8Array(source.rawBytes);
		try {
			for (let next: number | null = 0; next !== null; ) {
				stop.signal.throwIfAborted();
				const from: number = next;
				next = write.call(database, (scope: WorkScope) => {
					let offset: number | null = from;
					for (let read = 0; offset !== null && read < SLICES_AT_ONCE; read++) {
						const slice: RawContentSlice = readStored.call(
							raw,
							scope,
							source.account,
							source.raw,
							offset,
						);
						try {
							if (slice.totalBytes !== mail.byteLength || slice.sha256 !== source.rawSha256)
								unavailable();
							mail.set(slice.bytes, offset);
						} finally {
							slice.bytes.fill(0);
						}
						offset = slice.nextOffset;
					}
					return offset;
				}) as number | null;
				await yieldTurn();
			}
			if (digest(mail) !== source.rawSha256) unavailable();
			return mail;
		} catch (error) {
			mail.fill(0);
			throw error;
		}
	};
	/** Takes the file out of its mail and keeps it, if it is the very file that the list names. */
	const unpack = async (name: string, source: MailAttachmentSource): Promise<void> => {
		const mail = await readMail(source);
		let file: Uint8Array | undefined;
		try {
			file = await attachmentInWorker(mail, source.sha256, { signal: stop.signal });
			if (
				stop.signal.aborted ||
				file.byteLength !== source.size ||
				digest(file) !== source.sha256 ||
				!reads.holdsSource(source)
			)
				return;
			const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
			file = undefined;
			keep(name, { source, bytes, usedAt: clock.monotonicMs() });
		} finally {
			mail.fill(0);
			file?.fill(0);
		}
	};
	/** Ends when this file is kept or can't be. Everybody who asks for it meanwhile waits here. */
	const unpacked = (name: string, source: MailAttachmentSource): Promise<void> => {
		const running = unpacking.get(name);
		if (running) return running;
		if (stop.signal.aborted || unpacking.size >= ATTACHMENT_WAITING) return unavailable();
		const task = line
			.then(() => unpack(name, source))
			.catch(() => undefined)
			.finally(() => unpacking.delete(name));
		unpacking.set(name, task);
		line = task;
		return task;
	};

	return Object.freeze({
		async part(
			peer: NativeDevicePeer,
			{ messageId, sha256, offset }: AttachmentPartRequest,
		): Promise<AttachmentPart | undefined> {
			const listed = (): MailAttachmentSource | undefined => {
				const source = reads.getAttachmentSource(peer, messageId, sha256);
				return source && (offset < source.size || (offset === 0 && source.size === 0))
					? source
					: undefined;
			};
			const nameOf = ({ raw }: MailAttachmentSource): string => [messageId, sha256, raw.ref].join();
			let source = listed();
			if (source === undefined) return undefined;
			recheck();
			if (!kept.has(nameOf(source))) {
				if (asking >= ATTACHMENT_ASKING) unavailable();
				asking++;
				try {
					await unpacked(nameOf(source), source);
				} finally {
					asking--;
				}
				// Meanwhile the device can have lost its right, and the message its place.
				source = listed();
				if (source === undefined) return undefined;
			}
			const name = nameOf(source);
			const file = kept.get(name) ?? unavailable();
			file.usedAt = clock.monotonicMs();
			kept.delete(name);
			kept.set(name, file);
			const data = file.bytes.toString("base64url", offset, offset + ATTACHMENT_PART_BYTES);
			return Object.freeze({ messageId, sha256, offset, data });
		},
		recheck,
		async close(): Promise<void> {
			stop.abort();
			await line;
			recheck();
		},
	});
}

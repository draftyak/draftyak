import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

const PART = 524_288;
const preparing = { state: "preparing", id: SNAPSHOT_IDS.op, device: SNAPSHOT_IDS.device };
const ready = {
	...preparing,
	state: "ready",
	byteLength: 2 * PART + 100,
	sha256: "a".repeat(64),
	remainingMs: 600_000,
};
const answer = {
	id: ready.id,
	offset: 0,
	data: Buffer.from("DYTEST-backup").toString("base64url"),
};
export const backupValues: Readonly<Record<string, unknown>> = {
	BackupFile: ready,
	BackupPartRequest: { id: ready.id, offset: 0 },
	BackupPart: answer,
	BackupCancelRequest: { id: ready.id },
	BackupCancelled: { id: ready.id },
};

/** A case with `dataBytes` stands for a part whose data is that many zero bytes. */
export function withPartData(vector: ApiCase): ApiCase {
	const { dataBytes, ...fields } = vector;
	if (typeof dataBytes !== "number") return vector;
	const member = "part" in vector ? "part" : "value";
	const data = Buffer.alloc(dataBytes).toString("base64url");
	return { ...fields, [member]: { ...(vector[member] as object), data } };
}

export function backupCases(): ApiCase[] {
	const file = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `backup-file-${label}`,
		action: "response",
		route: "backup-file",
		value,
		valid,
	});
	const bound = (label: string, value: unknown, context: unknown, valid = false): ApiCase => ({
		id: `backup-file-for-${label}`,
		action: "backup-file",
		file: value,
		context,
		valid,
	});
	const asked = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `backup-part-request-${label}`,
		action: "request",
		route: "backup-part",
		value,
		valid,
	});
	const sent = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `backup-part-answer-${label}`,
		action: "response",
		route: "backup-part",
		value,
		valid,
	});
	// The part at `offset` with `dataBytes` zero bytes, for the request and file it answers.
	const part = (
		label: string,
		offset: number,
		dataBytes: number,
		valid = false,
		change: Record<string, unknown> = {},
	): ApiCase => ({
		id: `backup-part-${label}`,
		action: "backup-part",
		file: ready,
		request: { id: ready.id, offset },
		part: { id: ready.id, offset },
		dataBytes,
		...change,
		valid,
	});
	const owner = { operation: ready.id, device: ready.device };
	const { sha256: _, ...unhashed } = ready;
	const { device: __, ...unbound } = ready;
	const small = { ...ready, byteLength: 5 };
	const whole = { ...ready, byteLength: PART };
	return [
		file("preparing", preparing, true),
		file("preparing-with-length", { ...preparing, byteLength: 1 }),
		file("preparing-lower-case-id", { ...preparing, id: preparing.id.toLowerCase() }),
		file("preparing-lower-case-device", {
			...preparing,
			device: preparing.device.toLowerCase(),
		}),
		file("ready-alone", { ...preparing, state: "ready" }),
		file("failed", { ...preparing, state: "failed" }),
		file("without-hash", unhashed),
		file("upper-case-hash", { ...ready, sha256: "A".repeat(64) }),
		file("without-device", unbound),
		file("empty", { ...ready, byteLength: 0 }),
		file("one-byte", { ...ready, byteLength: 1 }, true),
		file("largest", { ...ready, byteLength: Number.MAX_SAFE_INTEGER }, true),
		file("fraction", { ...ready, byteLength: 1.5 }),
		file("no-time-left", { ...ready, remainingMs: 0 }),
		file("one-hour-left", { ...ready, remainingMs: 3_600_000 }, true),
		file("more-than-an-hour-left", { ...ready, remainingMs: 3_600_001 }),
		file("with-path", { ...ready, path: "backup.dyb" }),
		file("longer-than-a-safe-integer", { ...ready, byteLength: 2 ** 53 }),
		file("lower-case-id", { ...ready, id: ready.id.toLowerCase() }),
		file("lower-case-device", { ...ready, device: ready.device.toLowerCase() }),
		bound("its-device", ready, owner, true),
		bound("its-device-preparing", preparing, owner, true),
		bound("another-device", ready, { ...owner, device: SNAPSHOT_IDS.candidate }),
		bound("another-operation", ready, { ...owner, operation: SNAPSHOT_IDS.login }),
		bound("swapped-ids", ready, { operation: owner.device, device: owner.operation }),
		bound("no-device", ready, { operation: owner.operation }),
		bound("an-extra-member", ready, { ...owner, hub: "a".repeat(64) }),
		bound("a-file-without-device", unbound, owner),
		bound("an-invalid-file", { ...ready, byteLength: 0 }, owner),
		asked("largest-offset", { id: ready.id, offset: Number.MAX_SAFE_INTEGER }, true),
		asked("negative-offset", { id: ready.id, offset: -1 }),
		asked("fraction", { id: ready.id, offset: 0.5 }),
		asked("text-offset", { id: ready.id, offset: "0" }),
		asked("without-id", { offset: 0 }),
		asked("lower-case-id", { id: ready.id.toLowerCase(), offset: 0 }),
		asked("with-length", { id: ready.id, offset: 0, length: 1 }),
		asked("with-pin", { id: ready.id, offset: 0, pin: "123456" }),
		sent("no-bytes", { ...answer, data: "" }, true),
		sent("padded", { ...answer, data: "AA==" }),
		sent("standard-alphabet", { ...answer, data: "+/+/" }),
		sent("noncanonical", { ...answer, data: "AB" }),
		sent("line-end", { ...answer, data: "AAAA\n" }),
		sent("null", { ...answer, data: null }),
		sent("without-offset", { id: answer.id, data: answer.data }),
		sent("negative-offset", { ...answer, offset: -1 }),
		sent("fraction", { ...answer, offset: 0.5 }),
		sent("lower-case-id", { ...answer, id: answer.id.toLowerCase() }),
		{
			...sent("whole-part", { id: ready.id, offset: 0 }, true),
			dataBytes: PART,
		},
		{ ...sent("one-byte-over", { id: ready.id, offset: 0 }), dataBytes: PART + 1 },
		part("first", 0, PART, true),
		part("second", PART, PART, true),
		part("last", 2 * PART, 100, true),
		part("end", 2 * PART + 100, 0, true),
		part("of-a-one-part-file", 0, PART, true, { file: whole }),
		part("end-of-a-one-part-file", PART, 0, true, { file: whole }),
		part("of-a-small-file", 0, 5, true, { file: small }),
		part("end-of-a-small-file", 5, 0, true, { file: small }),
		part("empty-at-the-start", 0, 0),
		part("one-byte-short", 0, PART - 1),
		part("last-one-byte-short", 2 * PART, 99),
		part("last-one-byte-over", 2 * PART, 101),
		part("bytes-at-the-end", 2 * PART + 100, 1),
		part("past-the-end", 3 * PART, 0),
		part("between-parts", 1, PART),
		part("another-offset", 0, PART, false, { part: { id: ready.id, offset: PART } }),
		part("another-operation", 0, PART, false, { part: { id: SNAPSHOT_IDS.login, offset: 0 } }),
		part("another-request", 0, PART, false, { request: { id: SNAPSHOT_IDS.login, offset: 0 } }),
		part("another-file", 0, PART, false, { file: { ...ready, id: SNAPSHOT_IDS.login } }),
		part("a-file-in-preparation", 0, PART, false, { file: preparing }),
		part("an-invalid-file", 0, PART, false, { file: { ...ready, path: "backup.dyb" } }),
		part("an-invalid-request", 0, PART, false, { request: { id: ready.id, offset: 0, size: 1 } }),
		...(["request", "response"] as const).flatMap((action) =>
			(
				[
					["without-id", {}],
					["lower-case-id", { id: ready.id.toLowerCase() }],
					["with-device", { id: ready.id, device: ready.device }],
					["with-offset", { id: ready.id, offset: 0 }],
					["with-pin", { id: ready.id, pin: "123456" }],
					["two-operations", { id: [ready.id, SNAPSHOT_IDS.login] }],
				] as const
			).map(([label, value]) => ({
				id: `backup-cancel-${action === "request" ? action : "answer"}-${label}`,
				action,
				route: "backup-cancel",
				value,
				valid: false,
			})),
		),
	];
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/backup.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Delivery of a finished backup in parts to the device that signed it, and its cancellation. A case with dataBytes stands for a part whose data is that many zero bytes.",
			cases: backupCases(),
		},
	},
];

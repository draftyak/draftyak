import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
const PART = 524_288;
/** 1 GiB before encryption, and 1 MiB for what encryption adds. */
const LARGEST = 1_074_790_400;
const binding = { id: SNAPSHOT_IDS.op, device: SNAPSHOT_IDS.device };
const counts = { messages: 1_200, bodies: 300 };
const preparing = { state: "preparing", ...binding, ...counts };
const mbox = { file: "mbox", byteLength: 2 * PART + 100, sha256: "a".repeat(64) };
const metadata = { file: "metadata", byteLength: PART + 7, sha256: "b".repeat(64) };
const ready = {
	state: "ready",
	...binding,
	...counts,
	files: [mbox, metadata],
	remainingMs: 600_000,
};
const messages = { file: "messages", byteLength: PART + 7, sha256: "c".repeat(64) };
/** Of a chat account: one file, in which every message has its body. */
const chat = { ...ready, bodies: counts.messages, files: [messages] };
const failed = { state: "failed", ...binding, reason: "limit" };
const request = { id: binding.id, file: "mbox", offset: 0 };
const answer = { ...request, data: Buffer.from("DYTEST-export").toString("base64url") };
export const exportValues: Readonly<Record<string, unknown>> = {
	ExportStatus: ready,
	ExportPartRequest: request,
	ExportPart: answer,
	ExportCancelRequest: { id: binding.id },
	ExportCancelled: { id: binding.id },
};
const without = (value: ObjectValue, member: string): ObjectValue =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== member));

export function exportCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const status = (label: string, value: unknown, valid = false): void => {
		cases.push({
			id: `export-status-${label}`,
			action: "response",
			route: "export-status",
			value,
			valid,
		});
	};
	const bound = (label: string, value: unknown, context: unknown, valid = false): void => {
		cases.push({
			id: `export-status-for-${label}`,
			action: "export-status",
			status: value,
			context,
			valid,
		});
	};
	const wire = (
		prefix: string,
		action: "request" | "response",
		route: string,
		label: string,
		value: unknown,
		valid = false,
		more: ObjectValue = {},
	): void => {
		cases.push({ id: `${prefix}-${label}`, action, route, value, ...more, valid });
	};
	// The part of `file` at `offset` with `dataBytes` zero bytes, for the request and export it answers.
	const part = (
		label: string,
		file: string,
		offset: number,
		dataBytes: number,
		valid = false,
		change: ObjectValue = {},
	): void => {
		cases.push({
			id: `export-part-${label}`,
			action: "export-part",
			status: ready,
			request: { id: ready.id, file, offset },
			part: { id: ready.id, file, offset },
			dataBytes,
			...change,
			valid,
		});
	};

	// Every member of each state is needed, and none is known that names a place or a file.
	for (const [label, value] of Object.entries({ preparing, ready, chat, failed })) {
		status(label, value, true);
		for (const member of Object.keys(value))
			status(`${label}-without-${member}`, without(value, member));
		for (const [member, extra] of [
			["folder", "C:/DYTEST"],
			["name", "DYTEST.mbox.age"],
			["address", "owner@example.test"],
		] as const)
			status(`${label}-with-${member}`, { ...value, [member]: extra });
		status(`${label}-lower-case-id`, { ...value, id: ready.id.toLowerCase() });
		status(`${label}-lower-case-device`, { ...value, device: ready.device.toLowerCase() });
		status(`${label}-null-device`, { ...value, device: null });
	}
	status("unknown-state", { ...failed, state: "expired" });
	status("preparing-as-ready", { ...preparing, state: "ready" });
	status("failed-as-preparing", { ...failed, state: "preparing" });

	// Both states count alike: so far while the hub works, and in the end what the files hold.
	for (const [label, change, valid] of [
		["no-messages", { messages: 0, bodies: 0 }, true],
		["no-bodies", { bodies: 0 }, true],
		["all-bodies", { bodies: counts.messages }, true],
		["more-bodies-than-messages", { bodies: counts.messages + 1 }, false],
		[
			"largest-counts",
			{ messages: Number.MAX_SAFE_INTEGER, bodies: Number.MAX_SAFE_INTEGER },
			true,
		],
		["unsafe-messages", { messages: 2 ** 53 }, false],
		["negative-messages", { messages: -1, bodies: -1 }, false],
		["negative-bodies", { bodies: -1 }, false],
		["fraction-of-messages", { messages: 1_200.5 }, false],
		["fraction-of-bodies", { bodies: 0.5 }, false],
		["text-messages", { messages: "1200" }, false],
		["null-bodies", { bodies: null }, false],
	] as const)
		for (const value of [preparing, ready])
			status(`${value.state}-${label}`, { ...value, ...change }, valid);
	for (const [label, change, valid] of [
		["no-messages", { messages: 0, bodies: 0 }, true],
		[
			"largest-counts",
			{ messages: Number.MAX_SAFE_INTEGER, bodies: Number.MAX_SAFE_INTEGER },
			true,
		],
		["one-body-less", { bodies: counts.messages - 1 }, false],
		["one-body-more", { bodies: counts.messages + 1 }, false],
		["no-bodies", { bodies: 0 }, false],
	] as const)
		status(`chat-${label}`, { ...chat, ...change }, valid);
	status("preparing-with-files", { ...preparing, files: ready.files });
	status("preparing-with-time-left", { ...preparing, remainingMs: 600_000 });

	for (const reason of ["recipient", "limit", "cancelled", "unavailable"])
		status(`failed-${reason}`, { ...failed, reason }, true);
	for (const [label, change] of [
		["unknown-reason", { reason: "folder" }],
		["upper-case-reason", { reason: "LIMIT" }],
		["error-code", { reason: "UNAVAILABLE" }],
		["null-reason", { reason: null }],
		["two-reasons", { reason: ["limit", "cancelled"] }],
		["with-files", { files: ready.files }],
		["with-counts", counts],
		["with-detail", { detail: "DYTEST" }],
	] as const)
		status(`failed-${label}`, { ...failed, ...change });

	const files = (label: string, value: unknown, valid = false): void =>
		status(`ready-files-${label}`, { ...ready, files: value }, valid);
	files("in-the-wrong-order", [metadata, mbox]);
	files("mail-alone", [mbox]);
	files("metadata-alone", [metadata]);
	files("none", []);
	files("mail-twice", [mbox, mbox]);
	files("metadata-twice", [metadata, metadata]);
	files("three", [mbox, metadata, metadata]);
	files("by-name", { mbox, metadata });
	files("null", null);
	// With equal counts, so that only the list of files refuses them.
	for (const [label, list] of [
		["mail-and-messages", [mbox, messages]],
		["messages-and-metadata", [messages, metadata]],
		["messages-twice", [messages, messages]],
		["mail-metadata-and-messages", [mbox, metadata, messages]],
		["messages-by-name", { messages }],
		["messages-without-a-list", messages],
	] as const)
		status(`chat-files-${label}`, { ...chat, files: list });
	for (const [whole, index, file] of [
		[ready, 0, mbox],
		[ready, 1, metadata],
		[chat, 0, messages],
	] as const) {
		const change = (label: string, value: ObjectValue, valid = false): void =>
			status(
				`ready-files-${file.file}-${label}`,
				{ ...whole, files: whole.files.map((each, at) => (at === index ? value : each)) },
				valid,
			);
		for (const member of Object.keys(file)) change(`without-${member}`, without(file, member));
		change("unknown-kind", { ...file, file: "attachments" });
		change("upper-case-kind", { ...file, file: file.file.toUpperCase() });
		change("with-name", { ...file, name: "DYTEST.age" });
		change("with-path", { ...file, path: "C:/DYTEST/DYTEST.age" });
		change("empty", { ...file, byteLength: 0 });
		change("one-byte", { ...file, byteLength: 1 }, true);
		change("largest", { ...file, byteLength: LARGEST }, true);
		change("over-the-limit", { ...file, byteLength: LARGEST + 1 });
		change("fraction", { ...file, byteLength: 1.5 });
		change("text-length", { ...file, byteLength: "1" });
		change("upper-case-hash", { ...file, sha256: "A".repeat(64) });
		change("short-hash", { ...file, sha256: "a".repeat(63) });
	}
	for (const [label, remainingMs, valid] of [
		["no-time-left", 0, false],
		["last-millisecond", 1, true],
		["one-hour-left", 3_600_000, true],
		["more-than-an-hour-left", 3_600_001, false],
		["fraction-of-time", 0.5, false],
	] as const)
		status(`ready-${label}`, { ...ready, remainingMs }, valid);

	const owner = { operation: ready.id, device: ready.device, channel: "email" };
	for (const [label, value] of Object.entries({ preparing, ready, chat, failed })) {
		const own = { ...owner, channel: value === chat ? "chat" : "email" };
		bound(`its-device-${label}`, value, own, true);
		bound(`another-device-${label}`, value, { ...own, device: SNAPSHOT_IDS.candidate });
		bound(`another-operation-${label}`, value, { ...own, operation: SNAPSHOT_IDS.login });
	}
	bound("swapped-ids", ready, { ...owner, operation: owner.device, device: owner.operation });
	for (const member of Object.keys(owner)) bound(`no-${member}`, ready, without(owner, member));
	// The files and the counts are those of the account's channel.
	const everyBody = { bodies: counts.messages };
	for (const [label, value, channel, valid] of [
		["mail-files-of-a-chat-account", { ...ready, ...everyBody }, "chat", false],
		["the-chat-file-of-a-mail-account", chat, "email", false],
		["a-mail-account-with-every-body", { ...ready, ...everyBody }, "email", true],
		["a-chat-account-in-preparation", { ...preparing, ...everyBody }, "chat", true],
		["a-chat-account-in-preparation-without-a-body", preparing, "chat", false],
		["a-chat-account-that-failed", failed, "chat", true],
		["an-unknown-channel", failed, "sms", false],
	] as const)
		bound(label, value, { ...owner, channel }, valid);
	bound("an-extra-member", ready, { ...owner, hub: "a".repeat(64) });
	bound("a-status-without-device", without(ready, "device"), owner);
	bound("an-invalid-status", { ...ready, files: [metadata, mbox] }, owner);

	const asked = (label: string, value: unknown, valid = false): void =>
		wire("export-part-request", "request", "export-part", label, value, valid);
	asked("metadata", { ...request, file: "metadata" }, true);
	asked("messages", { ...request, file: "messages" }, true);
	asked("largest-offset", { ...request, offset: Number.MAX_SAFE_INTEGER }, true);
	for (const member of Object.keys(request)) asked(`without-${member}`, without(request, member));
	for (const [label, change] of [
		["unknown-file", { file: "attachments" }],
		["upper-case-file", { file: "MBOX" }],
		["both-files", { file: ["mbox", "metadata"] }],
		["null-file", { file: null }],
		["negative-offset", { offset: -1 }],
		["unsafe-offset", { offset: 2 ** 53 }],
		["fraction", { offset: 0.5 }],
		["text-offset", { offset: "0" }],
		["lower-case-id", { id: request.id.toLowerCase() }],
		["with-length", { length: 1 }],
		["with-name", { name: "DYTEST.age" }],
		["with-pin", { pin: "123456" }],
	] as const)
		asked(label, { ...request, ...change });

	const sent = (label: string, value: unknown, valid = false, more: ObjectValue = {}): void =>
		wire("export-part-answer", "response", "export-part", label, value, valid, more);
	sent("metadata", { ...answer, file: "metadata" }, true);
	sent("messages", { ...answer, file: "messages" }, true);
	sent("no-bytes", { ...answer, data: "" }, true);
	for (const member of Object.keys(answer)) sent(`without-${member}`, without(answer, member));
	for (const [label, change] of [
		["unknown-file", { file: "attachments" }],
		["null-file", { file: null }],
		["padded", { data: "AA==" }],
		["standard-alphabet", { data: "+/+/" }],
		["noncanonical", { data: "AB" }],
		["line-end", { data: "AAAA\n" }],
		["null", { data: null }],
		["negative-offset", { offset: -1 }],
		["unsafe-offset", { offset: 2 ** 53 }],
		["fraction", { offset: 0.5 }],
		["lower-case-id", { id: answer.id.toLowerCase() }],
		["with-name", { name: "DYTEST.age" }],
	] as const)
		sent(label, { ...answer, ...change });
	sent("whole-part", request, true, { dataBytes: PART });
	sent("one-byte-over", request, false, { dataBytes: PART + 1 });

	// All parts of the mail, then all of the metadata, then no bytes at the end.
	part("mbox-first", "mbox", 0, PART, true);
	part("mbox-second", "mbox", PART, PART, true);
	part("mbox-last", "mbox", 2 * PART, 100, true);
	part("metadata-first", "metadata", 0, PART, true);
	part("metadata-last", "metadata", PART, 7, true);
	part("end", "metadata", PART + 7, 0, true);
	part("end-of-the-mail", "mbox", 2 * PART + 100, 0);
	part("asked-again", "mbox", 0, PART, true, { status: { ...ready, remainingMs: 3_600_000 } });
	part("again-instead-of-the-next", "mbox", PART, PART, false, { part: request });
	part("again-instead-of-the-next-file", "metadata", 0, 100, false, {
		part: { ...request, offset: 2 * PART },
	});
	for (const [file, own] of [
		["mbox", ready],
		["metadata", ready],
		["messages", chat],
	] as const) {
		const last = file !== "mbox";
		const sized = (byteLength: number): ObjectValue => ({
			...own,
			files: own.files.map((each) => ({ ...each, byteLength })),
		});
		part(`${file}-of-a-small-export`, file, 0, 5, true, { status: sized(5) });
		part(`${file}-end-of-a-small-export`, file, 5, 0, last, { status: sized(5) });
		part(`${file}-of-one-part`, file, 0, PART, true, { status: sized(PART) });
		part(`${file}-end-after-one-part`, file, PART, 0, last, { status: sized(PART) });
		part(`${file}-last-of-the-largest`, file, LARGEST - PART, PART, true, {
			status: sized(LARGEST),
		});
		part(`${file}-end-of-the-largest`, file, LARGEST, 0, last, { status: sized(LARGEST) });
		part(`${file}-empty-at-the-start`, file, 0, 0, false, { status: own });
		part(`${file}-one-byte-short`, file, 0, PART - 1, false, { status: own });
		part(`${file}-between-parts`, file, 1, PART, false, { status: own });
		part(`${file}-past-the-end`, file, 3 * PART, 0, false, { status: own });
	}
	// The one file of a chat account, and none of the other two.
	const ofChat = { status: chat };
	part("messages-first", "messages", 0, PART, true, ofChat);
	part("messages-last", "messages", PART, 7, true, ofChat);
	part("messages-end", "messages", PART + 7, 0, true, ofChat);
	part("messages-last-one-byte-short", "messages", PART, 6, false, ofChat);
	part("messages-last-one-byte-over", "messages", PART, 8, false, ofChat);
	part("messages-bytes-at-the-end", "messages", PART + 7, 1, false, ofChat);
	part("mail-of-a-chat-account", "mbox", 0, PART, false, ofChat);
	part("metadata-of-a-chat-account", "metadata", 0, PART, false, ofChat);
	part("metadata-end-of-a-chat-account", "metadata", PART + 7, 0, false, ofChat);
	part("messages-of-a-mail-account", "messages", 0, PART);
	part("messages-end-of-a-mail-account", "messages", PART + 7, 0);
	part("messages-named-as-mail", "messages", 0, PART, false, { ...ofChat, part: request });
	part("mbox-last-one-byte-short", "mbox", 2 * PART, 99);
	part("mbox-last-one-byte-over", "mbox", 2 * PART, 101);
	part("metadata-last-one-byte-short", "metadata", PART, 6);
	part("metadata-last-one-byte-over", "metadata", PART, 8);
	part("bytes-at-the-end", "metadata", PART + 7, 1);
	part("another-offset", "mbox", 0, PART, false, { part: { ...request, offset: PART } });
	// Two parts of the same size at the same offset differ only in the file they name.
	part("the-other-file", "mbox", 0, PART, false, { part: { ...request, file: "metadata" } });
	part("the-other-file-asked", "metadata", 0, PART, false, { part: request });
	part("another-operation", "mbox", 0, PART, false, {
		part: { ...request, id: SNAPSHOT_IDS.login },
	});
	part("another-request", "mbox", 0, PART, false, {
		request: { ...request, id: SNAPSHOT_IDS.login },
	});
	part("another-export", "mbox", 0, PART, false, { status: { ...ready, id: SNAPSHOT_IDS.login } });
	part("an-export-in-preparation", "mbox", 0, PART, false, { status: preparing });
	part("a-failed-export", "mbox", 0, PART, false, { status: failed });
	part("a-cancelled-export", "mbox", 0, PART, false, {
		status: { ...failed, reason: "cancelled" },
	});
	part("files-in-the-wrong-order", "mbox", 0, PART, false, {
		status: { ...ready, files: [metadata, mbox] },
	});
	part("an-invalid-request", "mbox", 0, PART, false, { request: { ...request, size: 1 } });

	for (const [prefix, action] of [
		["export-cancel-request", "request"],
		["export-cancel-answer", "response"],
	] as const)
		for (const [label, value] of [
			["without-id", {}],
			["lower-case-id", { id: binding.id.toLowerCase() }],
			["with-device", binding],
			["with-file", { id: binding.id, file: "mbox" }],
			["with-reason", { id: binding.id, reason: "cancelled" }],
			["with-pin", { id: binding.id, pin: "123456" }],
			["two-operations", { id: [SNAPSHOT_IDS.op, SNAPSHOT_IDS.login] }],
		] as const)
			wire(prefix, action, "export-cancel", label, value);
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/export.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Delivery of an export's encrypted files in parts to the device that signed it, its state and its cancellation. A case with dataBytes stands for a part whose data is that many zero bytes.",
			cases: exportCases(),
		},
	},
];

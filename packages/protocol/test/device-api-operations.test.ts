import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import { SNAPSHOT_IAT, SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { jcsSha256 } from "../src/hash.ts";

const operations = api.DEVICE_API_ROUTES.slice(15);
const received = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

describe("device operation routes", () => {
	it("follow the first fifteen routes, which stay as they were", () => {
		expect(api.DEVICE_API_ROUTES[14]?.id).toBe("events");
		expect(jcsSha256(api.DEVICE_API_ROUTES.slice(0, 15))).toBe(
			"95129043c8e8df83b686a1e601e7bfd4aab65898f77c2b246913998e2cc5462a",
		);
	});
	it("each have their own list of known error codes", () => {
		expect(operations.map(({ id }) => id)).toEqual(Object.keys(api.DEVICE_API_ROUTE_ERRORS));
		expect(Object.isFrozen(api.DEVICE_API_ROUTE_ERRORS)).toBe(true);
		for (const [route, codes] of Object.entries(api.DEVICE_API_ROUTE_ERRORS)) {
			expect(new Set(codes).size, route).toBe(codes.length);
			expect(Object.isFrozen(codes), route).toBe(true);
			for (const code of codes) expect(api.DEVICE_API_ERRORS, route).toHaveProperty(code);
			for (const code of ["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND", "UNAVAILABLE"])
				expect(codes, route).toContain(code);
		}
	});
	it("take a PIN only to revoke a device", () => {
		for (const { id, request, statementType } of operations) {
			const schema = api.DEVICE_API_SCHEMAS[request];
			const takesPin = schema ? JSON.stringify(jsonSchemaOf(schema)).includes('"pin"') : false;
			expect(takesPin, id).toBe(id === "device-revocation");
			expect(api.DEVICE_API_ROUTE_ERRORS[id]?.includes("PIN_INVALID"), id).toBe(takesPin);
			expect(statementType, id).toBeNull();
		}
	});
});

describe("recovery over the device API", () => {
	const status = {
		id: SNAPSHOT_IDS.op,
		state: "waiting",
		startedAt: SNAPSHOT_IAT,
		remainingMs: 1,
		lapsesAt: SNAPSHOT_IAT + 1,
	};
	it("offers only its status and its cancellation", () => {
		expect(
			api.DEVICE_API_ROUTES.filter((route) => /recover/i.test(JSON.stringify(route))).map(
				({ method, path }) => `${method} ${path}`,
			),
		).toEqual(["GET /device/v1/recovery", "POST /device/v1/recovery/cancel"]);
	});
	it("says when none is in progress and never mixes waiting with ready", () => {
		for (const [recovery, valid] of [
			[null, true],
			[status, true],
			[{ ...status, state: "ready", remainingMs: 0 }, true],
			[{ ...status, state: "ready" }, false],
			[{ ...status, remainingMs: 0 }, false],
			[{ ...status, remainingMs: 86_400_001 }, false],
			[{ ...status, lapsesAt: status.startedAt }, false],
			[undefined, false],
		] as const) {
			expect(api.checkRouteResponse("recovery-status", { recovery })).toBe(valid);
			expect(api.checkRouteResponseBytes("recovery-status", received({ recovery }))).toBe(valid);
		}
	});
	it("cancels whatever is in progress, without naming it or a PIN", () => {
		for (const [value, valid] of [
			[{}, true],
			[{ id: status.id }, false],
			[{ pin: "123456" }, false],
		] as const) {
			expect(api.checkRouteRequest("recovery-cancel", value)).toBe(valid);
			expect(api.checkRouteRequestBytes("recovery-cancel", received(value))).toBe(valid);
		}
		expect(api.checkRouteRequest("recovery-cancel", undefined)).toBe(false);
	});
});

describe("listeners over the device API", () => {
	const listener = {
		id: SNAPSHOT_IDS.op,
		address: "192.168.1.20",
		port: 8443,
		state: "listening",
		reached: false,
	};
	it("accepts one canonical text for each address", () => {
		for (const [address, valid] of [
			["192.168.1.20", true],
			["fd00::20", true],
			["::1", true],
			["fd00:0::20", false],
			["FD00::20", false],
			["::ffff:192.168.1.20", false],
			["::ffff:c0a8:114", false],
			["::", false],
			["0.0.0.0", false],
			["ff02::1", false],
			["fd00::20%1", false],
			["hub.example.test", false],
		] as const)
			expect(
				api.checkRouteResponse("listener-status", { listeners: [{ ...listener, address }] }),
				address,
			).toBe(valid);
	});
	it("fits eight listeners of the longest form into the answer", () => {
		const listeners = Array.from({ length: 8 }, (_, index) => ({
			...listener,
			id: `${listener.id.slice(0, -1)}${index}`,
			address: `fdff:ffff:ffff:ffff:ffff:ffff:ffff:fff${index}`,
			port: 65_535,
			state: "address-missing",
		}));
		expect(api.checkRouteResponseBytes("listener-status", received({ listeners }))).toBe(true);
		expect(
			api.checkRouteResponse("listener-status", {
				listeners: [...listeners, { ...listener, port: 1024 }],
			}),
		).toBe(false);
	});
	it("removes one listener by its id alone", () => {
		for (const [value, valid] of [
			[{ id: listener.id }, true],
			[{ address: listener.address, port: listener.port }, false],
			[{ id: listener.id, pin: "123456" }, false],
		] as const)
			expect(api.checkRouteRequest("listener-removal", value)).toBe(valid);
	});
});

describe("backup delivery over the device API", () => {
	const PART = api.BACKUP_PART_BYTES;
	const owner = { operation: SNAPSHOT_IDS.op, device: SNAPSHOT_IDS.device };
	const fileOf = (bytes: Buffer): api.BackupFile => ({
		state: "ready",
		id: owner.operation,
		device: owner.device,
		byteLength: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		remainingMs: 1_000,
	});
	const partAt = (bytes: Buffer, offset: number): api.BackupPart => ({
		id: owner.operation,
		offset,
		data: bytes.subarray(offset, offset + PART).toString("base64url"),
	});
	it("binds the file to the operation and to the device that signed it", () => {
		const file = fileOf(randomBytes(10));
		for (const value of [file, { state: "preparing", id: file.id, device: file.device }]) {
			expect(api.checkRouteResponse("backup-file", value)).toBe(true);
			expect(api.checkBackupFile(value, owner)).toBe(true);
			for (const change of [
				{ device: SNAPSHOT_IDS.candidate },
				{ operation: SNAPSHOT_IDS.candidate },
			])
				expect(api.checkBackupFile(value, { ...owner, ...change })).toBe(false);
			const { device: _, ...unbound } = value;
			expect(api.checkRouteResponse("backup-file", unbound)).toBe(false);
			expect(api.checkBackupFile(unbound, owner)).toBe(false);
		}
	});
	it("rebuilds a file of any size from exactly the parts it asked for", () => {
		for (const length of [1, PART - 1, PART, PART + 1, 2 * PART + 77]) {
			const bytes = randomBytes(length),
				file = fileOf(bytes),
				saved: Buffer[] = [];
			const ask = (offset: number): Buffer => {
				const request = { id: file.id, offset };
				expect(api.checkRouteRequest("backup-part", request)).toBe(true);
				const answer = received(partAt(bytes, offset));
				expect(api.checkRouteResponseBytes("backup-part", answer)).toBe(true);
				const part = JSON.parse(answer.toString("utf8")) as api.BackupPart;
				expect(api.checkBackupPart(part, request, file)).toBe(true);
				return Buffer.from(part.data, "base64url");
			};
			for (let offset = 0; offset < length; offset += PART) saved.push(ask(offset));
			// The device compares the whole file before its last request lets the hub delete it.
			expect(file).toMatchObject({
				byteLength: Buffer.concat(saved).byteLength,
				sha256: createHash("sha256").update(Buffer.concat(saved)).digest("hex"),
			});
			expect(ask(length)).toHaveLength(0);
		}
	});
	it("refuses a part that is oversized, cut short, moved or from another file", () => {
		const bytes = randomBytes(2 * PART),
			file = fileOf(bytes),
			request = { id: file.id, offset: PART },
			part = partAt(bytes, PART);
		expect(api.checkBackupPart(part, request, file)).toBe(true);
		for (const wrong of [
			{ ...part, data: bytes.subarray(PART, 2 * PART - 1).toString("base64url") },
			{ ...part, data: "" },
			partAt(bytes, 0),
			{ ...part, id: SNAPSHOT_IDS.login },
			{ ...part, last: true },
		])
			expect(api.checkBackupPart(wrong, request, file)).toBe(false);
		const oversized = { ...part, data: bytes.subarray(0, PART + 1).toString("base64url") };
		expect(api.checkRouteResponse("backup-part", oversized)).toBe(false);
		expect(api.checkRouteResponseBytes("backup-part", received(oversized))).toBe(false);
		expect(received(oversized).byteLength).toBeLessThan(1_048_576);
		expect(api.checkBackupPart(part, request, { ...file, id: SNAPSHOT_IDS.login })).toBe(false);
		expect(api.checkBackupPart(partAt(bytes, PART), { ...request, offset: 0 }, file)).toBe(false);
	});
	it("cancels one backup by its operation alone", () => {
		for (const [value, valid] of [
			[{ id: owner.operation }, true],
			[{}, false],
			[{ id: owner.operation, device: owner.device }, false],
			[{ id: owner.operation, pin: "123456" }, false],
		] as const) {
			expect(api.checkRouteRequestBytes("backup-cancel", received(value))).toBe(valid);
			expect(api.checkRouteResponseBytes("backup-cancel", received(value))).toBe(valid);
		}
	});
	it("answers false for hostile objects instead of running or throwing them", () => {
		const file = fileOf(randomBytes(4)),
			throwing = new Proxy(
				{},
				{
					get: () => {
						throw new Error("read");
					},
				},
			);
		expect(api.checkBackupFile(throwing, owner)).toBe(false);
		expect(api.checkBackupFile(file, throwing as typeof owner)).toBe(false);
		expect(api.checkBackupPart(throwing, { id: file.id, offset: 0 }, file)).toBe(false);
	});
});

describe("export delivery over the device API", () => {
	const PART = api.EXPORT_PART_BYTES;
	const LARGEST = api.EXPORT_FILE_MAX_BYTES;
	const owner = {
		operation: SNAPSHOT_IDS.op,
		device: SNAPSHOT_IDS.device,
		channel: "email" as const,
	};
	const binding = { id: owner.operation, device: owner.device };
	const counts = { messages: 1_200, bodies: 300 };
	const preparing: api.ExportStatus = { state: "preparing", ...binding, ...counts };
	const failed = (reason: string) => ({ state: "failed", ...binding, reason });
	const fileOf = <Kind extends api.ExportFileKind>(
		file: Kind,
		bytes: Buffer,
	): api.ExportFile<Kind> => ({
		file,
		byteLength: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	});
	const statusOf = (mbox: Buffer, metadata: Buffer) => ({
		state: "ready" as const,
		...binding,
		...counts,
		files: [fileOf("mbox", mbox), fileOf("metadata", metadata)] as const,
		remainingMs: 1_000,
	});
	const chatStatusOf = (messages: Buffer) => ({
		state: "ready" as const,
		...binding,
		messages: counts.messages,
		bodies: counts.messages,
		files: [fileOf("messages", messages)] as const,
		remainingMs: 1_000,
	});
	const partAt = (file: api.ExportFileKind, bytes: Buffer, offset: number): api.ExportPart => ({
		id: owner.operation,
		file,
		offset,
		data: bytes.subarray(offset, offset + PART).toString("base64url"),
	});
	it("binds every state to the operation, its account's channel and the device that signed it", () => {
		const chat = chatStatusOf(randomBytes(10)),
			ofChat = { ...owner, channel: "chat" as const };
		expect(api.checkExportStatus(chat, ofChat)).toBe(true);
		expect(api.checkExportStatus(chat, owner)).toBe(false);
		for (const status of [
			preparing,
			statusOf(randomBytes(10), randomBytes(20)),
			...["recipient", "limit", "cancelled", "unavailable"].map(failed),
		]) {
			expect(api.checkRouteResponseBytes("export-status", received(status))).toBe(true);
			expect(api.checkExportStatus(status, owner)).toBe(true);
			expect(api.checkExportStatus(status, ofChat)).toBe(status.state === "failed");
			for (const change of [
				{ device: SNAPSHOT_IDS.candidate },
				{ operation: SNAPSHOT_IDS.candidate },
			])
				expect(api.checkExportStatus(status, { ...owner, ...change })).toBe(false);
			const { device: _, ...unbound } = status;
			expect(api.checkRouteResponse("export-status", unbound)).toBe(false);
			expect(api.checkExportStatus(unbound, owner)).toBe(false);
		}
		expect(api.checkRouteResponse("export-status", failed("folder"))).toBe(false);
	});
	it("counts the messages and their bodies while the hub works and once the files are ready", () => {
		const ready: api.ExportStatus = statusOf(randomBytes(10), randomBytes(20));
		for (const status of [preparing, ready]) {
			for (const [messages, bodies, valid] of [
				[0, 0, true],
				[1_200, 0, true],
				[1_200, 1_200, true],
				[1_200, 1_201, false],
				[1_200, undefined, false],
				[undefined, 0, false],
			] as const)
				expect(
					api.checkRouteResponseBytes("export-status", received({ ...status, messages, bodies })),
					`${status.state} ${messages} ${bodies}`,
				).toBe(valid);
		}
		expect(api.checkRouteResponse("export-status", { ...failed("limit"), ...counts })).toBe(false);
	});
	it("rebuilds both files of any size from exactly the parts it asked for, one after the other", () => {
		for (const [mail, lines] of [
			[1, 1],
			[PART - 1, 2 * PART],
			[PART, PART],
			[PART + 1, PART - 1],
			[2 * PART + 77, PART + 5],
		] as const) {
			const bytes: Record<api.ExportFileKind, Buffer> = {
					mbox: randomBytes(mail),
					metadata: randomBytes(lines),
					messages: Buffer.alloc(0),
				},
				status = statusOf(bytes.mbox, bytes.metadata);
			const ask = (file: api.ExportFileKind, offset: number): Buffer => {
				const request = { id: status.id, file, offset };
				expect(api.checkRouteRequest("export-part", request)).toBe(true);
				const answer = received(partAt(file, bytes[file], offset));
				expect(api.checkRouteResponseBytes("export-part", answer)).toBe(true);
				const part = JSON.parse(answer.toString("utf8")) as api.ExportPart;
				expect(api.checkExportPart(part, request, status)).toBe(true);
				return Buffer.from(part.data, "base64url");
			};
			for (const { file, byteLength, sha256 } of status.files) {
				const saved: Buffer[] = [];
				for (let offset = 0; offset < byteLength; offset += PART) {
					saved.push(ask(file, offset));
					// The answer was lost, so the device asks for the same part again.
					expect(ask(file, offset).equals(saved.at(-1) as Buffer)).toBe(true);
				}
				expect(createHash("sha256").update(Buffer.concat(saved)).digest("hex")).toBe(sha256);
			}
			// The device compares both files before its last request lets the hub delete them.
			expect(ask("metadata", lines)).toHaveLength(0);
			const early = { id: status.id, file: "mbox", offset: mail };
			expect(api.checkExportPart({ ...early, data: "" }, early, status)).toBe(false);
		}
	});
	it("lists the mail and then the metadata, once each and up to the largest size", () => {
		const { files, ...status } = statusOf(randomBytes(1), randomBytes(1)),
			[mbox, metadata] = files;
		for (const [list, valid] of [
			[[mbox, metadata], true],
			[[metadata, mbox], false],
			[[mbox, mbox], false],
			[[mbox], false],
			[[mbox, metadata, metadata], false],
			[
				[
					{ ...mbox, byteLength: LARGEST },
					{ ...metadata, byteLength: LARGEST },
				],
				true,
			],
			[[{ ...mbox, byteLength: LARGEST + 1 }, metadata], false],
			[[mbox, { ...metadata, byteLength: LARGEST + 1 }], false],
		] as const)
			expect(
				api.checkRouteResponseBytes("export-status", received({ ...status, files: list })),
				JSON.stringify(list),
			).toBe(valid);
	});
	it("gives a chat account's messages as one file, each of them with its body", () => {
		for (const length of [1, PART - 1, PART, PART + 1]) {
			const bytes = randomBytes(length),
				status: api.ExportStatus = chatStatusOf(bytes);
			expect(api.checkRouteResponseBytes("export-status", received(status))).toBe(true);
			const ask = (file: api.ExportFileKind, offset: number): Buffer | undefined => {
				const request = { id: status.id, file, offset };
				expect(api.checkRouteRequestBytes("export-part", received(request))).toBe(true);
				const part = partAt(file, bytes, offset);
				expect(api.checkRouteResponseBytes("export-part", received(part))).toBe(true);
				return api.checkExportPart(part, request, status)
					? Buffer.from(part.data, "base64url")
					: undefined;
			};
			const saved: Buffer[] = [];
			for (let offset = 0; offset < length; offset += PART)
				saved.push(ask("messages", offset) as Buffer);
			expect(Buffer.concat(saved).equals(bytes)).toBe(true);
			// It is the last file, so the request that lets the hub delete it stands at its end.
			expect(ask("messages", length)).toHaveLength(0);
			for (const other of ["mbox", "metadata"] as const)
				for (const offset of [0, length]) expect(ask(other, offset), other).toBeUndefined();
			const mail = statusOf(bytes, bytes),
				request = { id: mail.id, file: "messages", offset: 0 };
			expect(api.checkExportPart(partAt("messages", bytes, 0), request, mail)).toBe(false);
		}
	});
	it("never mixes a chat account's file with those of a mail account", () => {
		const status = chatStatusOf(randomBytes(1)),
			[messages] = status.files,
			[mbox, metadata] = statusOf(randomBytes(1), randomBytes(1)).files;
		for (const [change, valid] of [
			[{}, true],
			[{ messages: 0, bodies: 0 }, true],
			[{ bodies: status.bodies - 1 }, false],
			[{ files: [{ ...messages, byteLength: LARGEST }] }, true],
			[{ files: [{ ...messages, byteLength: LARGEST + 1 }] }, false],
			[{ files: [messages, messages] }, false],
			[{ files: [mbox, messages] }, false],
			[{ files: [messages, metadata] }, false],
			[{ files: [mbox, metadata, messages] }, false],
			[{ files: [mbox, metadata] }, true],
		] as const)
			expect(
				api.checkRouteResponseBytes("export-status", received({ ...status, ...change })),
				JSON.stringify(change),
			).toBe(valid);
	});
	it("leaves room for what age adds to the largest export", () => {
		// The header and nonce of one X25519 recipient, and a tag for each 64 KiB.
		const plain = 1_073_741_824,
			encrypted = 184 + plain + 16 * (plain / 65_536);
		expect(encrypted).toBeLessThanOrEqual(LARGEST);
	});
	it("refuses a part that is oversized, cut short, moved or from the other file", () => {
		// Both files hold the same bytes, so that only a part's own members tell them apart.
		const bytes = randomBytes(2 * PART),
			status = statusOf(bytes, bytes),
			request = { id: status.id, file: "mbox", offset: PART },
			part = partAt("mbox", bytes, PART);
		expect(api.checkExportPart(part, request, status)).toBe(true);
		for (const wrong of [
			{ ...part, data: bytes.subarray(PART, 2 * PART - 1).toString("base64url") },
			{ ...part, data: "" },
			partAt("mbox", bytes, 0),
			partAt("metadata", bytes, PART),
			{ ...part, id: SNAPSHOT_IDS.login },
			{ ...part, last: true },
		])
			expect(api.checkExportPart(wrong, request, status)).toBe(false);
		const oversized = { ...part, data: bytes.subarray(0, PART + 1).toString("base64url") };
		expect(api.checkRouteResponseBytes("export-part", received(oversized))).toBe(false);
		expect(received(oversized).byteLength).toBeLessThan(1_048_576);
		for (const other of [{ ...status, id: SNAPSHOT_IDS.login }, preparing, failed("cancelled")])
			expect(api.checkExportPart(part, request, other)).toBe(false);
		for (const change of [{ offset: 0 }, { file: "metadata" }])
			expect(api.checkExportPart(part, { ...request, ...change }, status)).toBe(false);
	});
	it("cancels one export by its operation alone", () => {
		for (const [value, valid] of [
			[{ id: owner.operation }, true],
			[{}, false],
			[binding, false],
			[{ id: owner.operation, pin: "123456" }, false],
		] as const) {
			expect(api.checkRouteRequestBytes("export-cancel", received(value))).toBe(valid);
			expect(api.checkRouteResponseBytes("export-cancel", received(value))).toBe(valid);
		}
	});
	it("has no member for a folder, a file name or an address", () => {
		const names = new Set<string>();
		const collect = (value: unknown): void => {
			if (value === null || typeof value !== "object") return;
			for (const [name, inner] of Object.entries(value)) {
				if (name === "properties") for (const member of Object.keys(inner)) names.add(member);
				collect(inner);
			}
		};
		const routes = operations.filter(({ id }) => id.startsWith("export-"));
		expect(routes).toHaveLength(3);
		for (const { request, response } of routes)
			for (const schema of [api.DEVICE_API_SCHEMAS[request], api.DEVICE_API_SCHEMAS[response]])
				if (schema) collect(jsonSchemaOf(schema));
		expect([...names].toSorted()).toEqual([
			"bodies",
			"byteLength",
			"data",
			"device",
			"file",
			"files",
			"id",
			"messages",
			"offset",
			"reason",
			"remainingMs",
			"sha256",
			"state",
		]);
	});
	it("answers false for hostile objects instead of running or throwing them", () => {
		const status = statusOf(randomBytes(4), randomBytes(4)),
			request = { id: status.id, file: "mbox", offset: 0 },
			throwing = new Proxy(
				{},
				{
					get: () => {
						throw new Error("read");
					},
				},
			);
		expect(api.checkExportStatus(throwing, owner)).toBe(false);
		expect(api.checkExportStatus(status, throwing as typeof owner)).toBe(false);
		expect(api.checkExportPart(throwing, request, status)).toBe(false);
		expect(api.checkExportPart(partAt("mbox", randomBytes(4), 0), throwing, status)).toBe(false);
		expect(api.checkExportPart(partAt("mbox", randomBytes(4), 0), request, throwing)).toBe(false);
	});
});

describe("switching a plugin off over the device API", () => {
	const route = "plugin-disable",
		largest = Number.MAX_SAFE_INTEGER,
		request = {
			registryId: SNAPSHOT_IDS.op,
			versionId: SNAPSHOT_IDS.candidate,
			registryGeneration: 4,
		},
		answer = { ...request, registryGeneration: 5 };
	const asks = (value: unknown): boolean => api.checkRouteRequestBytes(route, received(value));
	const answers = (value: unknown): boolean => api.checkRouteResponseBytes(route, received(value));
	it("asks for a generation that another can follow, and answers one that followed", () => {
		for (const [registryGeneration, asked, answered] of [
			[0, false, false],
			[1, true, false],
			[2, true, true],
			[4.5, false, false],
			[largest - 1, true, true],
			[largest, false, true],
			[largest + 1, false, false],
		] as const) {
			expect(asks({ ...request, registryGeneration }), `${registryGeneration}`).toBe(asked);
			expect(answers({ ...answer, registryGeneration }), `${registryGeneration}`).toBe(answered);
		}
	});
	it("holds two different ids and a generation, and no PIN, name, path or address", () => {
		for (const changed of [
			{ registryId: undefined },
			{ versionId: undefined },
			{ registryGeneration: undefined },
			{ versionId: request.registryId },
			{ registryId: request.registryId.toLowerCase() },
			{ pin: "123456" },
			{ name: "DYTEST" },
			{ path: "C:/DYTEST" },
			{ address: "owner@example.test" },
		]) {
			expect(asks({ ...request, ...changed }), JSON.stringify(changed)).toBe(false);
			expect(answers({ ...answer, ...changed }), JSON.stringify(changed)).toBe(false);
		}
		const members = ["registryGeneration", "registryId", "versionId"];
		for (const schema of [api.PluginDisableRequest, api.PluginDisabled]) {
			const [form] = Object.values(jsonSchemaOf(schema).$defs ?? {});
			expect(Object.keys(form?.properties ?? {}).toSorted()).toEqual(members);
			expect(form?.required?.toSorted()).toEqual(members);
		}
	});
	it("believes only an answer for the asked plugin and version, one generation later", () => {
		for (const [changedAnswer, changedRequest, valid] of [
			[{}, {}, true],
			[{ registryGeneration: 2 }, { registryGeneration: 1 }, true],
			[{ registryGeneration: largest }, { registryGeneration: largest - 1 }, true],
			[{ registryGeneration: 4 }, {}, false],
			[{ registryGeneration: 6 }, {}, false],
			[{ registryId: SNAPSHOT_IDS.login }, {}, false],
			[{ versionId: SNAPSHOT_IDS.login }, {}, false],
			[{ registryId: request.versionId, versionId: request.registryId }, {}, false],
			[{ state: "disabled" }, {}, false],
			[{}, { pin: "123456" }, false],
		] as const) {
			const off = { ...answer, ...changedAnswer },
				asked = { ...request, ...changedRequest };
			expect(api.checkPluginDisabled(off, asked), JSON.stringify([off, asked])).toBe(valid);
		}
	});
	it("needs the admin capability alone and is no operation", () => {
		const peer = {
			role: "device",
			known: true,
			revoked: false,
			epoch: 1,
			confirmedEpoch: 1,
			capabilities: ["admin"],
			sidecarClaim: false,
			bootstrapDone: true,
		};
		expect(api.routeAllows(route, peer)).toBe(true);
		for (const changed of [
			{ capabilities: ["read", "draft", "organize", "approve"] },
			{ confirmedEpoch: 0 },
			{ revoked: true },
			{ role: "host:sms" },
		])
			expect(api.routeAllows(route, { ...peer, ...changed }), JSON.stringify(changed)).toBe(false);
		for (const kind of ["plugin.disable", "plugin.enable"]) {
			expect(api.requiredCapability(kind), kind).toBeUndefined();
			expect(api.routeAllows("new-operation", peer, { kind }), kind).toBe(false);
			const ids = [request.registryId, request.versionId];
			expect(api.OperationRequest.safeParse({ kind, ids }).success, kind).toBe(false);
		}
	});
	it("answers false for hostile objects instead of running or throwing them", () => {
		const throwing = new Proxy(
			{},
			{
				get: () => {
					throw new Error("read");
				},
			},
		);
		expect(api.checkPluginDisabled(throwing, request)).toBe(false);
		expect(api.checkPluginDisabled(answer, throwing)).toBe(false);
	});
});

describe("device revocation", () => {
	const request = { device: SNAPSHOT_IDS.candidate, pin: "123456" };
	it("refuses a request without its PIN in value and received form", () => {
		const { pin: _, ...unproven } = request;
		for (const [value, valid] of [
			[request, true],
			[unproven, false],
			[{ ...request, force: true }, false],
		] as const) {
			expect(api.checkRouteRequest("device-revocation", value)).toBe(valid);
			expect(api.checkRouteRequestBytes("device-revocation", received(value))).toBe(valid);
		}
	});
	it("keeps the answers of a new and an earlier revocation apart", () => {
		for (const [value, valid] of [
			[{ revoked: true, reapproval: 2 }, true],
			[{ revoked: false, reapproval: 0 }, true],
			[{ revoked: false, reapproval: 2 }, false],
			[{ revoked: true, reapproval: 2, device: request.device }, false],
		] as const) {
			expect(api.checkRouteResponse("device-revocation", value)).toBe(valid);
			expect(api.checkRouteResponseBytes("device-revocation", received(value))).toBe(valid);
		}
	});
});

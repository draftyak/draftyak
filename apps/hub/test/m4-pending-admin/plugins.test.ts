import type { SignedEnvelope } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import type { AdminAcceptContext } from "../../src/identity/challenges-admin.ts";
import type { PluginOperationRequest } from "../../src/identity/pending-admin/plugins.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { PluginActivationErrorCode } from "../../src/kernel/plugin-runtime-errors.ts";
import type { PluginActivations, PluginReview } from "../../src/plugins/activation/index.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, refusal, refusalOf, refused, row, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { Authorizer } = await import("../../src/authz/authorizer.ts");
const { consumeAccountApproval } = await import("../../src/identity/pending-admin/accounts.ts");
const { consumePluginApproval } = await import("../../src/identity/pending-admin/plugins.ts");
const { MAX_DEVICE_PENDING_ADMIN } = await import("../../src/identity/pending-admin/records.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { PluginActivationError } = await import("../../src/kernel/plugin-runtime-errors.ts");
const { checkChallenge } = await import("@draftyak/protocol/device-api");

const UNAVAILABLE = refused("UNAVAILABLE");
const STALE = refused("STALE");
const NOT_FOUND = refused("NOT_FOUND");
const SPENT = refused("CHALLENGE_INVALID");
const FORBIDDEN = refused("DEVICE_REFUSED", "FORBIDDEN");
const TTL = 120_000;

const fixtures: ServiceFixture[] = [];
async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await f.close();
});

type Step = "open" | "review" | "prepare" | "apply";
/** Stands in for the plugin switch, which reads files and knows what the app brings. */
function pluginSwitch(f: ServiceFixture) {
	const { store, audit, devices } = f.session;
	const { ownerUserId, epoch } = devices.currentState();
	const database = new WorkDatabase(store);
	const authorizer = new Authorizer(devices);
	const operations = new Map<string, { readonly device: string; readonly review: PluginReview }>();
	/** What happens at a step besides its work: it fails, takes time or something else changes. */
	const at: { [S in Step]?: (sql?: SqlTransaction) => unknown } = {};
	const checked = new Set<string>();
	const contexts: AdminAcceptContext[] = [];
	const refuse = (code: PluginActivationErrorCode): never => {
		throw new PluginActivationError(code);
	};
	const admit = (peer: NativeDevicePeer, kind: string): string => {
		try {
			return store.read((db) => authorizer.requirePeerKind(db, peer, kind)).deviceId;
		} catch {
			return refuse("forbidden");
		}
	};
	const own = (peer: NativeDevicePeer, id: string): PluginReview => {
		const found = operations.get(id);
		const device = admit(peer, found?.review.kind ?? "plugin.install");
		if (found?.device !== device) return refuse("not_found");
		if (found.review.expiresAt <= f.time.wall) return refuse("stale");
		return found.review;
	};
	const activations: Omit<
		PluginActivations,
		"isOn" | "stage" | "disable" | "quarantine" | "start" | "misused" | "save"
	> = {
		async open(peer, raw) {
			const { kind, ids } = raw as PluginOperationRequest;
			const [registryId = "", versionId = ""] = ids;
			const device = admit(peer, kind);
			for (const { review } of operations.values())
				if (review.subject.registryId === registryId && review.expiresAt > f.time.wall)
					return refuse("conflict");
			await at.open?.();
			const digest = "a".repeat(64);
			const digests = { inventoryDigest: digest, manifestDigest: digest, egressDigest: digest };
			const install = kind === "plugin.install";
			const subject = {
				...{ v: 1, registryId, pluginId: "gmail", ownerUserId, epoch },
				intent: install ? "install" : "upgrade",
				from: install
					? null
					: { versionId: newId(), version: "1.0.0", registryGeneration: 6, state: "staged" },
				to: {
					...{ versionId, version: "1.1.0", registryGeneration: install ? 1 : 7 },
					...{ appVersion: "1.1.0", ...digests, sendDigest: null, surfaceDigest: digest },
				},
			};
			const id = newId(f.time.wall);
			const times = { expiresAt: f.time.wall + TTL, remainingMs: TTL };
			const review = { id, kind, subject, digest: jcsSha256(subject as never), ...times };
			operations.set(id, { device, review: review as unknown as PluginReview });
			return review as unknown as PluginReview;
		},
		review(peer, id) {
			at.review?.();
			return own(peer, id);
		},
		cancel(peer, id) {
			own(peer, id);
			operations.delete(id);
		},
		async prepare(peer, id) {
			own(peer, id);
			await at.prepare?.();
			checked.add(id);
		},
		write: (work) => {
			const result = database.write((scope) => work(scope, database.sql(scope)));
			for (const id of checked) operations.delete(id);
			return result;
		},
		apply(scope, context) {
			contexts.push(context);
			const sql = database.sql(scope);
			const { statement, operationVersion, deviceId } = consumePluginApproval(context, sql, scope);
			const { subject, digest, kind } = operations.get(statement.op)?.review ?? refuse("stale");
			expect(checked).toContain(statement.op);
			expect([statement.kind, statement.digest]).toEqual([kind, digest]);
			expect(operationVersion).toBe(subject.to.registryGeneration);
			audit.append(sql, {
				id: newId(),
				at: f.time.wall,
				action: "plugin.activated",
				actor: { kind: "device", id: deviceId },
				refs: { plugin: subject.registryId },
			});
			at.apply?.(sql);
		},
	};
	const parts = { at, operations, contexts, database, refuse };
	return { activations: activations as PluginActivations, ...parts };
}

const installing = (kind: PluginOperationRequest["kind"] = "plugin.install") =>
	({ kind, ids: [newId(), newId()] }) satisfies PluginOperationRequest;
/** What the approval window does: request, review, check the challenge against it, sign. */
async function approval(
	f: ServiceFixture,
	service: PendingAdminService,
	request: PluginOperationRequest,
	device: TestDevice = f.device,
) {
	const { id } = await service.open(device.peer, request);
	const review = service.review(device.peer, id);
	const asked = { kind: "admin.v1", id } as const;
	const sign = (pin?: string): SignedEnvelope =>
		envelope(service.challenge(device.peer, asked), device, pin);
	const challenge = service.challenge(device.peer, asked);
	const facts = { hub: f.session.identity.hid, device: native.idOf(device) };
	expect(checkChallenge(challenge, review, asked, facts)).toBe(true);
	const signed = envelope(challenge, device);
	const accept = (envelope: SignedEnvelope = signed) =>
		service.accept(device.peer, "admin.v1", envelope);
	return { id, review, signed, sign, accept };
}
async function opened(kind?: PluginOperationRequest["kind"]) {
	const f = await setup();
	const own = pluginSwitch(f);
	const service = f.create({ plugins: async () => own.activations });
	const request = installing(kind);
	return { f, ...own, service, request, ...(await approval(f, service, request)) };
}
/** A second device with every right, confirmed by the first. */
async function secondDevice(f: ServiceFixture): Promise<TestDevice> {
	const device = await f.candidate();
	const service = f.create({ pairConfirmSas: () => SAS });
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(device)],
		preset: "desktop",
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return device;
}
const activated = (f: ServiceFixture): number =>
	f.auditLog().split('"action":"plugin.activated"').length - 1;
function expectOff(f: ServiceFixture, id: string): void {
	expect(activated(f)).toBe(0);
	expect(f.auditLog()).not.toContain(".approved");
	expect(row(f, id)?.consumed_at).toBeNull();
}
/** The fixture has one hub at a time: later services replace the first one's challenges. */
async function twoDevices() {
	const f = await setup();
	const other = await secondDevice(f);
	const own = pluginSwitch(f);
	return { f, other, ...own, service: f.create({ plugins: async () => own.activations }) };
}

describe("the owner's approval of a plugin", () => {
	it.each(["plugin.install", "plugin.upgrade"] as const)(
		"carries out one %s, with one audit row, once",
		async (kind) => {
			const { f, service, request, id, review, signed, accept } = await opened(kind);
			const [plugin, versionId] = request.ids;
			expect(review).toMatchObject({
				kind,
				digest: row(f, id)?.target_digest,
				subject: { registryId: plugin, to: { versionId } },
				remainingMs: TTL,
			});
			expectOff(f, id);

			expect(await accept()).toEqual({ kind: "admin.v1", id });
			expect(activated(f)).toBe(1);
			expect(row(f, id)?.consumed_at).toBe(f.time.wall);
			const approved = f
				.auditLog()
				.split("\n")
				.filter((line) => line.includes(".approved"));
			expect(approved).toHaveLength(1);
			expect(JSON.parse(approved[0] ?? "")).toMatchObject({
				action: `admin.${kind.replace(".", "_")}.approved`,
				actor: { kind: "device", id: native.idOf(f.device) },
				refs: { plugin, operation: id },
			});

			expect(await refusalOf(accept())).toEqual(SPENT);
			expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
			expect(refusal(() => service.challenge(f.device.peer, { kind: "admin.v1", id }))).toEqual(
				STALE,
			);
			// Neither does it belong to a later operation on the same plugin.
			const next = await approval(f, service, request);
			expect(await refusalOf(next.accept(signed))).toEqual(SPENT);
			expect(activated(f)).toBe(1);
		},
	);

	it("checks the PIN before the files, and the files before the change", async () => {
		const { f, at, id, sign, accept } = await opened();
		const prepare = vi.fn();
		at.prepare = prepare;
		expect(await refusalOf(accept(sign("000000")))).toEqual(refused("PIN_REFUSED", "PIN_INVALID"));
		expect(prepare).not.toHaveBeenCalled();
		expectOff(f, id);
		await accept(sign());
		expect(prepare).toHaveBeenCalledOnce();
		expect(activated(f)).toBe(1);
	});

	it.each([
		["input", refused("INVALID_REQUEST")],
		["not_found", NOT_FOUND],
		["conflict", UNAVAILABLE],
		["stale", STALE],
		["approval", SPENT],
		["files", STALE],
		["release", STALE],
		["inactive", UNAVAILABLE],
		["unsettled", UNAVAILABLE],
		["unavailable", UNAVAILABLE],
		// The device still has the right, so there is no code for its loss.
		["forbidden", UNAVAILABLE],
	] as const)(
		"answers the switch's refusal %s with a fixed code at every step",
		async (code, expected) => {
			const { f, at, operations, service, request, id, sign, accept, refuse } = await opened();
			at.review = () => refuse(code);
			expect(refusal(() => service.review(f.device.peer, id))).toEqual(expected);
			at.review = undefined;
			for (const step of ["prepare", "apply"] as const) {
				const signed = sign();
				at[step] = () => refuse(code);
				expect(await refusalOf(accept(signed)), step).toEqual(expected);
				expectOff(f, id);
				at[step] = undefined;
				// Only when the hub couldn't answer the same signature counts again.
				if (expected !== UNAVAILABLE) expect(await refusalOf(accept(signed)), step).toEqual(SPENT);
				expect(operations.has(id)).toBe(true);
			}
			at.open = () => refuse(code);
			expect(await refusalOf(service.open(f.device.peer, request))).toEqual(expected);
			at.open = undefined;
			expect(count(f, "pending_admin_operations")).toBe(1);
		},
	);

	it("lets the same signature be used again after the hub couldn't answer", async () => {
		const { f, at, id, accept, refuse } = await opened();
		for (const step of ["prepare", "apply"] as const) {
			at[step] = () => refuse("unavailable");
			expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
			at[step] = undefined;
		}
		expectOff(f, id);
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(activated(f)).toBe(1);
	});

	it("says nothing about the plugin or its files in a refusal or in the audit log", async () => {
		const { f, at, id, accept } = await opened();
		const text = "DYTEST C:/plugins/gmail-1.1.0/index.mjs";
		at.prepare = () => {
			throw Object.assign(new Error(text), { path: text });
		};
		const error: unknown = await accept().catch((reason: unknown) => reason);
		expect(await refusalOf(Promise.reject(error))).toEqual(UNAVAILABLE);
		expect(JSON.stringify([error, String(error), (error as Error).stack])).not.toContain("DYTEST");
		expect(f.auditLog()).not.toMatch(/DYTEST|gmail|1\.1\.0/);
		expectOff(f, id);
	});

	it("is told once, in its own transaction, and to the switch alone", async () => {
		const { f, at, contexts, database, id, accept, refuse } = await opened();
		at.apply = () => refuse("unavailable");
		await refusalOf(accept());
		at.apply = (sql) => {
			const scope = { sql: sql as SqlTransaction };
			for (const context of contexts)
				for (const consume of [consumePluginApproval, consumeAccountApproval])
					expect(refusal(() => consume(context, scope.sql, scope))).toEqual(UNAVAILABLE);
		};
		await accept();
		expect(contexts).toHaveLength(2);
		database.write((scope) => {
			for (const context of contexts)
				expect(refusal(() => consumePluginApproval(context, database.sql(scope), scope))).toEqual(
					UNAVAILABLE,
				);
		});
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
	});

	it("stands for nothing when the switch doesn't use it up", async () => {
		const { f, activations, service, id, accept } = await opened();
		activations.apply = () => undefined;
		expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
		expectOff(f, id);
		expect(service.review(f.device.peer, id).id).toBe(id);
	});

	it.each(["wall", "mono"] as const)("ends after two minutes by the %s clock", async (clock) => {
		const { f, service, request, id, accept } = await opened();
		f.time[clock] += TTL + 1;
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
		expect(refusal(() => service.challenge(f.device.peer, { kind: "admin.v1", id }))).toEqual(
			STALE,
		);
		expect(await refusalOf(accept())).toEqual(SPENT);
		expectOff(f, id);
		await (await approval(f, service, request)).accept();
		expect(activated(f)).toBe(1);
	});

	it.each([
		["its time runs out", TTL + 1, SPENT],
		["the PIN counts no longer", 30_001, refused("PIN_REFUSED", "UNAVAILABLE")],
	])("changes nothing when %s while the files are checked", async (_name, ms, expected) => {
		const { f, at, id, accept } = await opened();
		at.prepare = () => {
			f.time.mono += ms;
			f.time.wall += ms;
		};
		expect(await refusalOf(accept())).toEqual(expected);
		expectOff(f, id);
	});

	it("doesn't cover files that changed after the review", async () => {
		const { f, at, operations, service, id, accept, sign } = await opened();
		const found = operations.get(id) ?? expect.unreachable("DYTEST operation missing");
		const { subject } = found.review;
		const other = { ...subject, to: { ...subject.to, inventoryDigest: "b".repeat(64) } };
		operations.set(id, { ...found, review: { ...found.review, subject: other } as PluginReview });
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
		expect(await refusalOf(accept())).toEqual(STALE);
		operations.set(id, found);
		expect(await refusalOf(accept())).toEqual(SPENT);
		at.prepare = () => {
			throw new PluginActivationError("files");
		};
		expect(await refusalOf(accept(sign()))).toEqual(STALE);
		expectOff(f, id);
	});
});

describe("devices and plugins side by side", () => {
	it("keeps an operation to its device, and a plugin to one operation at a time", async () => {
		const { f, other, service } = await twoDevices();
		const request = installing();
		const { id, signed, accept } = await approval(f, service, request);
		for (const work of [
			() => service.review(other.peer, id),
			() => service.challenge(other.peer, { kind: "admin.v1", id }),
		])
			expect(refusal(work)).toEqual(NOT_FOUND);
		expect(await refusalOf(service.accept(other.peer, "admin.v1", signed))).toEqual(SPENT);
		expect(await refusalOf(service.open(other.peer, request))).toEqual(UNAVAILABLE);
		await accept();
		await (await approval(f, service, request, other)).accept();
		expect(activated(f)).toBe(2);
	});

	it("keeps two plugins apart", async () => {
		const { f, service, id, signed, accept } = await opened();
		const second = await approval(f, service, installing());
		const { signature } = signed;
		expect(await refusalOf(second.accept({ ...second.signed, signature }))).toEqual(
			refused("SIGNATURE_INVALID"),
		);
		await second.accept(second.sign());
		expect(activated(f)).toBe(1);
		expect(service.review(f.device.peer, id).id).toBe(id);
		await accept();
		expect(activated(f)).toBe(2);
	});

	it("replaces the device's own last operation when it asks again, unless its answer is checked", async () => {
		const { f, at, service, request, id, signed, accept } = await opened();
		const again = await approval(f, service, request);
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
		expect(await refusalOf(again.accept(signed))).toEqual(SPENT);
		expect(await refusalOf(accept())).toEqual(SPENT);

		const file = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		at.prepare = () => {
			reading.resolve();
			return file.promise;
		};
		const accepting = again.accept(again.sign());
		await reading.promise;
		expect(await refusalOf(service.open(f.device.peer, request))).toEqual(UNAVAILABLE);
		file.resolve();
		expect(await accepting).toEqual({ kind: "admin.v1", id: again.id });
		expect(activated(f)).toBe(1);
	});

	it("refuses a device without the right, whether it asks or answers", async () => {
		const { f, other, at, operations, service } = await twoDevices();
		const candidate = await f.candidate();
		expect(await refusalOf(service.open(candidate.peer, installing()))).toEqual(FORBIDDEN);
		const { store, devices } = f.session;
		const { id, accept } = await approval(f, service, installing(), other);
		at.prepare = () => store.write((tx) => devices.revoke(tx, native.idOf(other), { kind: "cli" }));
		expect(await refusalOf(accept())).toEqual(FORBIDDEN);
		expectOff(f, id);
		expect(f.auditLog()).toContain("challenge.refused.device_refused");
		operations.clear();
		expect(await refusalOf(service.open(other.peer, installing()))).toEqual(FORBIDDEN);
	});

	it("undoes everything when the device loses its right within the change itself", async () => {
		const { f, other, at, service } = await twoDevices();
		const { id, accept } = await approval(f, service, installing(), other);
		at.apply = (sql) =>
			f.session.devices.revoke(sql as SqlTransaction, native.idOf(other), { kind: "cli" });
		expect(await refusalOf(accept())).toEqual(FORBIDDEN);
		expectOff(f, id);
		expect(service.review(other.peer, id).id).toBe(id);
	});
});

describe("opening an operation", () => {
	it("gives the plugin free again when the device has too many open", async () => {
		const { f, other, operations, service } = await twoDevices();
		for (let opened = 0; opened < MAX_DEVICE_PENDING_ADMIN; opened++)
			service.open(f.device.peer, { kind: "account.mode-full", ids: [f.createAccount()] });
		const request = installing();
		expect(await refusalOf(service.open(f.device.peer, request))).toEqual(UNAVAILABLE);
		expect(operations.size).toBe(0);
		await (await approval(f, service, request, other)).accept();
		expect(activated(f)).toBe(1);
	});

	it("counts asking again for the same plugin only once", async () => {
		const { f, service, request } = await opened();
		for (let opened = 0; opened < 2 * MAX_DEVICE_PENDING_ADMIN; opened++)
			await service.open(f.device.peer, request);
	});

	it("refuses while the switch can't be opened, and asks for it again", async () => {
		const f = await setup();
		const { activations } = pluginSwitch(f);
		const plugins = vi.fn(async () => activations);
		plugins.mockRejectedValueOnce(new Error("DYTEST C:/release.manifest.json"));
		const service = f.create({ plugins });
		const request = installing();
		expect(plugins).not.toHaveBeenCalled();
		expect(await refusalOf(service.open(f.device.peer, request))).toEqual(UNAVAILABLE);
		await (await approval(f, service, request)).accept();
		expect(plugins).toHaveBeenCalledTimes(2);
	});

	it("refuses other ids at once", async () => {
		const { f, service } = await opened();
		for (const ids of [[], [newId()], [newId(), newId(), newId()], ["gmail", "1.0.0"]])
			expect(refusal(() => service.open(f.device.peer, { kind: "plugin.install", ids }))).toEqual(
				refused("INVALID_REQUEST"),
			);
	});
});

describe("closing", () => {
	it.each(["open", "prepare"] as const)(
		"waits for the files that %s reads, and changes nothing",
		async (step) => {
			const { f, at, operations, service, request, id, accept } = await opened();
			const file = Promise.withResolvers<void>();
			const reading = Promise.withResolvers<void>();
			at[step] = () => {
				reading.resolve();
				return file.promise;
			};
			const other = { ...request, ids: [newId(), newId()] };
			const work = refusalOf(step === "open" ? service.open(f.device.peer, other) : accept());
			await reading.promise;
			let closed = false;
			const closing = service.close().then(() => {
				closed = true;
			});
			expect(refusal(() => service.open(f.device.peer, request))).toEqual(UNAVAILABLE);
			await new Promise(setImmediate);
			expect(closed).toBe(false);
			file.resolve();
			expect(await work).toEqual(UNAVAILABLE);
			await closing;
			expectOff(f, id);
			expect([...operations.keys()]).toEqual([id]);
		},
	);
});

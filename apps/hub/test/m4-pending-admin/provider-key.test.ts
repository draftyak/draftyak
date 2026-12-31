import path from "node:path";
import type { Challenge, OperationRequest, SignedEnvelope } from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiInstance, NewAiInstance } from "../../src/ai/instances/store.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, refusal, refusalOf, refused, row } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { configuration, hosted, local, MESSAGES, signedIn } = await import(
	"../ai-providers/instances-fixture.ts"
);
const { holdsAny, provider } = await import("../credentials/helpers.ts");
const { signInModule } = await import("../lifecycle/module-plugin-helpers.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeAiInstances, nativeApprovals, nativeDeviceAuthority } = await import(
	"../../src/lifecycle/session.ts"
);
const { checkChallenge, checkRouteResponse } = await import("@draftyak/protocol/device-api");
const { jcsSha256 } = await import("@draftyak/protocol/hash");

const KEY = "DYTEST-provider-key-one";
const OTHER = "DYTEST-provider-key-two";
const TTL_MS = 120_000;
const OWN_SERVER = "https://models.example.com/v1/chat/completions";
const OTHER_SERVER = "https://other.example.com/v1/chat/completions";
const stale = refused("STALE");
const unknown = refused("NOT_FOUND");
const denied = refused("DEVICE_REFUSED", "FORBIDDEN");
const wrongPin = refused("PIN_REFUSED", "PIN_INVALID");

type Service = PendingAdminService;
const fixtures: ServiceFixture[] = [];
async function setup(...options: Parameters<typeof serviceFixture>): Promise<ServiceFixture> {
	const f = await serviceFixture(...options);
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.useRealTimers();
	for (const f of fixtures.splice(0)) await f.close();
});

/** A provider without a key, as the owner adds one. */
const add = (
	f: ServiceFixture,
	input: NewAiInstance = hosted(),
	owner = native.owner(f.native),
): string => {
	const { records } = nativeAiInstances(f.session);
	return f.session.store.write((tx) => records.create(tx, owner, input)).id;
};
const held = (f: ServiceFixture, id: string): AiInstance => {
	const { records } = nativeAiInstances(f.session);
	return (
		f.session.store.read((db) => records.find(db, id)) ?? expect.unreachable("no such provider")
	);
};
function configure(f: ServiceFixture, id: string, changes: Partial<NewAiInstance>): void {
	const { records } = nativeAiInstances(f.session);
	const now = held(f, id);
	const next = configuration({ ...now, ...changes });
	f.session.store.write((tx) =>
		records.configure(tx, now.ownerUserId, id, now.configurationRevision, next),
	);
}
const credentials = (f: ServiceFixture): string[] =>
	f.session.store
		.read((db) =>
			db.all<{ owner_id: string; kind: string }>("SELECT owner_id,kind FROM main.credentials"),
		)
		.map(({ owner_id, kind }) => `${owner_id} ${kind}`);
/** What a request to this provider would carry. */
async function keyOf(f: ServiceFixture, id: string): Promise<unknown> {
	const reference = held(f, id).credentialRef;
	if (reference === null) return null;
	const vault = new CredentialVault(f.session.store, f.session.audit, f.key, f.clock);
	try {
		return await vault.withCredential(
			reference,
			provider(id),
			{ requestClass: "send" },
			(value) => value.kind === "provider-key" && value.key,
		);
	} finally {
		vault.destroy();
	}
}
const wanted = (id: string): OperationRequest => ({ kind: "tool.secret-set", ids: [id] });
const open = (service: Service, device: TestDevice, id: string): string =>
	service.open(device.peer, wanted(id)).id;
const send = (service: Service, device: TestDevice, operation: string, secret = KEY) =>
	service.secret(device.peer, operation, { secret });
const ask = (service: Service, device: TestDevice, operation: string): Challenge =>
	service.challenge(device.peer, { kind: "admin.v1", id: operation });
const accept = (service: Service, device: TestDevice, signed: SignedEnvelope) =>
	service.accept(device.peer, "admin.v1", signed);
/** A key that only waits for the hub to check the PIN. */
function ready(service: Service, device: TestDevice, id: string, key = KEY) {
	const operation = open(service, device, id);
	send(service, device, operation, key);
	return { operation, signed: envelope(ask(service, device, operation), device) };
}
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = f.create();
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(candidate)],
		preset,
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
/** The hub's own copy of the key, not a copy of it. */
const kept = (f: ServiceFixture, operation: string): Uint8Array =>
	nativeApprovals(f.session)
		.get()
		.records.withSecret(operation, (secret) => secret);
const text = (secret: Uint8Array): string => Buffer.from(secret).toString("latin1");
const ERASED = "\0".repeat(KEY.length);

/** Whether a table or the database's own files hold one of these. */
const holds = (f: ServiceFixture, needles: readonly string[]): boolean =>
	holdsAny(f.session.store, path.join(f.files.folder, "draftyak.db"), needles);
const entries = (f: ServiceFixture) =>
	f
		.auditLog()
		.trim()
		.split("\n")
		.map(
			(line) =>
				JSON.parse(line) as { action: string; actor: unknown; refs: Record<string, string> },
		);

describe("a provider's key", () => {
	it("goes from the request to the vault with one key and one PIN", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const operation = open(service, f.device, id);
		const review = service.review(f.device.peer, operation);
		expect(checkRouteResponse("operation-review", review)).toBe(true);
		const subject = {
			v: 1,
			intent: "set",
			instanceId: id,
			configurationRevision: 1,
			pluginId: "ai-messages-api",
			providerName: "Messages",
			endpoint: MESSAGES,
			profile: "messages-api-v1",
		};
		expect(review).toEqual({
			id: operation,
			kind: "tool.secret-set",
			digest: jcsSha256(subject),
			subject,
			expiresAt: f.time.wall + TTL_MS,
			remainingMs: TTL_MS,
		});
		expect(refusal(() => ask(service, f.device, operation))).toEqual(stale);

		expect(send(service, f.device, operation)).toEqual({ id: operation });
		const target = { kind: "admin.v1", id: operation } as const;
		const challenge = ask(service, f.device, operation);
		expect(
			checkChallenge(challenge, review, target, {
				hub: f.session.identity.hid,
				device: native.idOf(f.device),
			}),
		).toBe(true);
		const secret = kept(f, operation);
		const signed = envelope(challenge, f.device);
		expect(credentials(f)).toEqual([]);
		expect(await accept(service, f.device, signed)).toEqual(target);

		expect(credentials(f)).toEqual([`${id} provider-key`]);
		expect(await keyOf(f, id)).toBe(KEY);
		expect(held(f, id)).toMatchObject({ configurationRevision: 1, state: "enabled" });
		expect(text(secret)).toBe(ERASED);
		const [approved] = entries(f).slice(-1);
		expect(approved).toMatchObject({
			action: "admin.tool_secret_set.approved",
			actor: { kind: "device", id: native.idOf(f.device) },
			refs: { instance: id, operation },
		});

		expect((await refusalOf(accept(service, f.device, signed))).wire).toBe("CHALLENGE_INVALID");
		for (const again of [
			() => service.review(f.device.peer, operation),
			() => send(service, f.device, operation),
			() => ask(service, f.device, operation),
		])
			expect(refusal(again)).toEqual(stale);
		const traces = [KEY, Buffer.from(KEY).toString("base64url"), jcsSha256(KEY)];
		const shown = [f.auditLog(), JSON.stringify([review, challenge])].join("\n");
		for (const trace of traces) expect(shown.includes(trace), trace).toBe(false);
		expect([holds(f, traces), holds(f, [operation])]).toEqual([false, true]);
	});

	it("takes the place of the last one, whose requests end", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const other = add(f, local({ endpoint: OWN_SERVER }));
		await accept(service, f.device, ready(service, f.device, id).signed);
		await accept(service, f.device, ready(service, f.device, other).signed);
		const first = held(f, id).credentialRef ?? "";
		const vault = new CredentialVault(f.session.store, f.session.audit, f.key, f.clock);
		let signal: AbortSignal | undefined;
		const request = vault.withCredential(
			first,
			provider(id),
			{ requestClass: "send" },
			(_value, use) => {
				signal = use.signal;
				return new Promise(() => {});
			},
		);
		const ended = expect(request).rejects.toThrow();
		await vi.waitFor(() => expect(signal).toBeDefined());

		const { operation, signed } = ready(service, f.device, id, OTHER);
		expect(service.review(f.device.peer, operation).subject).toMatchObject({ intent: "replace" });
		expect(signal?.aborted).toBe(false);
		await accept(service, f.device, signed);
		await ended;
		expect(signal?.aborted).toBe(true);
		vault.destroy();
		expect(credentials(f).toSorted()).toEqual(
			[`${id} provider-key`, `${other} provider-key`].toSorted(),
		);
		expect(held(f, id).credentialRef).not.toBe(first);
		expect([await keyOf(f, id), await keyOf(f, other)]).toEqual([OTHER, KEY]);
	});

	it("waits for the next try after a wrong PIN and isn't stored before the right one", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const { operation, signed } = ready(service, f.device, id);
		expect(await refusalOf(accept(service, f.device, { ...signed, pin: "111222" }))).toEqual(
			wrongPin,
		);
		expect((await refusalOf(accept(service, f.device, signed))).wire).toBe("CHALLENGE_INVALID");
		expect(refusal(() => send(service, f.device, operation, OTHER))).toEqual(stale);
		expect(credentials(f)).toEqual([]);
		await accept(service, f.device, envelope(ask(service, f.device, operation), f.device));
		expect(await keyOf(f, id)).toBe(KEY);
	});

	it("isn't stored if the audit log can't record it, and can then be approved again", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const { signed } = ready(service, f.device, id);
		const tag = f.session.store.read((db) =>
			db.get<{ audit_tag: string }>("SELECT audit_tag FROM main.audit_meta"),
		)?.audit_tag;
		const setTag = (value = "") =>
			f.session.store.write((tx) => tx.run("UPDATE main.audit_meta SET audit_tag=?", [value]));
		const work = refusalOf(accept(service, f.device, signed));
		setTag("0".repeat(64));
		expect((await work).wire).toBe("UNAVAILABLE");
		setTag(tag);
		expect(credentials(f)).toEqual([]);
		await accept(service, f.device, signed);
		expect(await keyOf(f, id)).toBe(KEY);
	});
});

describe("who may give a key to which provider", () => {
	it("is a device with the admin right, for a provider that its owner has", async () => {
		const f = await setup();
		const phone = await confirmed(f, "mobile");
		const desktop = await confirmed(f, "desktop");
		const service = f.create();
		const id = add(f);
		const stranger = newId();
		f.session.store.write((tx) =>
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [stranger, f.time.wall]),
		);
		const foreign = add(f, hosted(), stranger);
		const opened = count(f, "pending_admin_operations");
		for (const target of [foreign, newId()])
			expect(refusal(() => open(service, f.device, target))).toEqual(unknown);
		expect(refusal(() => open(service, phone, id))).toEqual(denied);
		for (const forged of [
			{ ids: [] },
			{ ids: [id, id] },
			{ ids: ["not-an-id"] },
			{ secret: KEY },
			{ endpoint: OWN_SERVER },
			{ intent: "set" },
		])
			expect(refusal(() => service.open(f.device.peer, { ...wanted(id), ...forged }))).toEqual(
				refused("INVALID_REQUEST"),
			);
		expect(count(f, "pending_admin_operations")).toBe(opened);

		const operation = open(service, f.device, id);
		expect(refusal(() => send(service, desktop, operation))).toEqual(unknown);
		expect(refusal(() => send(service, phone, operation))).toEqual(denied);
		for (const secret of ["", " ", "two words", "line\n", "é", "x".repeat(8193)])
			expect(
				refusal(() => send(service, f.device, operation, secret)),
				secret.slice(0, 9),
			).toEqual(refused("INVALID_REQUEST"));
		expect(refusal(() => ask(service, f.device, operation))).toEqual(stale);
	});

	const composed = () => setup(undefined, (files) => signInModule(files).composition);
	it.each<[string, NewAiInstance, (() => Promise<ServiceFixture>)?]>([
		["on this computer, which would get it unencrypted", local()],
		[
			"in the local network, which would get it unencrypted",
			local({
				endpoint: "http://192.168.1.20:8080/v1/chat/completions",
				allowPlaintextLan: true,
			}),
		],
		["whose plugin the hub doesn't have", hosted({ pluginId: "dytest-other-plugin" })],
		["whose plugin serves another profile", hosted({ pluginId: "ai-chat-completions" })],
		["that signs in by a way of its own", signedIn(), composed],
	])("isn't one %s", async (_name, input, create = setup) => {
		const f = await create();
		const service = f.create();
		const id = add(f, input);
		const opened = count(f, "pending_admin_operations");
		expect(refusal(() => open(service, f.device, id))).toEqual(stale);
		expect(count(f, "pending_admin_operations")).toBe(opened);
		expect(credentials(f)).toEqual([]);
	});

	it("isn't one without encryption either for a part of the hub that needs no approval", async () => {
		const f = await setup();
		const owner = native.owner(f.native);
		const { store } = f.session;
		const { keys } = nativeAiInstances(f.session);
		const unencrypted = expect.objectContaining({ code: "AI_INSTANCE_ENDPOINT_REFUSED" });
		const lan = {
			endpoint: "http://192.168.1.20:8080/v1/chat/completions",
			allowPlaintextLan: true,
		};
		for (const id of [add(f, local()), add(f, local(lan))]) {
			// Nothing stores this key, so it's put past the part that refuses it.
			const vault = new CredentialVault(store, f.session.audit, f.key, f.clock);
			store.write((tx) =>
				vault.createInTransaction(tx, provider(id), { kind: "provider-key", key: KEY }),
			);
			vault.destroy();
			expect(() => store.read((db) => keys.find(db, owner, id))).toThrow(unencrypted);
			const set = () =>
				store.write((tx) => keys.set(tx, owner, id, Buffer.from(OTHER), { kind: "cli", id: null }));
			expect(set).toThrow(unencrypted);
			expect(await keyOf(f, id)).toBe(KEY);
		}
	});
});

const removing = (f: ServiceFixture, id: string) => {
	const { records } = nativeAiInstances(f.session);
	f.session.store.write((tx) => records.setState(tx, native.owner(f.native), id, "removing"));
};
/** What makes an approval one for another provider than the owner reviewed. */
const configureAddress = (f: ServiceFixture, id: string) =>
	configure(f, id, { endpoint: OTHER_SERVER });
const configureModel = (f: ServiceFixture, id: string) =>
	configure(f, id, { model: "dytest-other-model" });
describe("a key that waits for its approval", () => {
	it.each<[string, (f: ServiceFixture, id: string) => unknown]>([
		["has another address", configureAddress],
		["has another model", configureModel],
		["is being removed", removing],
	])("is overwritten once its provider %s", async (_name, change) => {
		const f = await setup();
		const service = f.create();
		const id = add(f, local({ endpoint: OWN_SERVER }));
		const { operation, signed } = ready(service, f.device, id);
		const secret = kept(f, operation);
		change(f, id);
		expect(refusal(() => service.review(f.device.peer, operation))).toEqual(stale);
		expect(text(secret)).toBe(ERASED);
		expect(refusal(() => ask(service, f.device, operation))).toEqual(stale);
		expect(refusal(() => send(service, f.device, operation))).toEqual(stale);
		expect((await refusalOf(accept(service, f.device, signed))).wire).toBe("CHALLENGE_INVALID");
		expect(credentials(f)).toEqual([]);
	});

	it.each<[string, (f: ServiceFixture, id: string, device: TestDevice) => unknown, string]>([
		["its provider has another address", configureAddress, "STALE"],
		["its provider has another model", configureModel, "STALE"],
		["its provider is being removed", removing, "STALE"],
		[
			"its device is revoked",
			(f, _id, device) =>
				nativeDeviceAuthority(f.session).revocation.revokeFromCli(native.idOf(device)),
			"FORBIDDEN",
		],
	])("isn't stored if %s while the PIN is checked", async (_name, change, wire) => {
		const f = await setup();
		const device = await confirmed(f, "desktop");
		const service = f.create();
		const id = add(f, local({ endpoint: OWN_SERVER }));
		const { operation, signed } = ready(service, device, id);
		const secret = kept(f, operation);
		const work = refusalOf(accept(service, device, signed));
		change(f, id, device);
		expect((await work).wire).toBe(wire);
		expect(text(secret)).toBe(ERASED);
		expect(credentials(f)).toEqual([]);
		expect(row(f, operation)?.consumed_at).toBeNull();
	});

	it.each<
		[string, (f: ServiceFixture, service: Service, device: TestDevice, id: string) => unknown]
	>([
		["its device asks again", (_f, service, device, id) => open(service, device, id)],
		[
			"its time is over",
			(f, service, _device, id) => {
				f.time.mono += TTL_MS + 1;
				// Any device's next request makes the hub look at what has ended.
				open(service, f.device, id);
			},
		],
		[
			"its device is revoked",
			(f, _service, device) =>
				nativeDeviceAuthority(f.session).revocation.revokeFromCli(native.idOf(device)),
		],
		[
			"its provider is given up",
			(f, _service, _device, id) => nativeApprovals(f.session).get().providerKeys?.forget(id),
		],
		["its service closes", (_f, service) => service.close()],
		["the session closes", (f) => f.session.close()],
	])("is overwritten when %s", async (_name, end) => {
		const f = await setup();
		const device = await confirmed(f, "desktop");
		const service = f.create();
		const id = add(f);
		const secret = kept(f, ready(service, device, id).operation);
		expect(text(secret)).toBe(KEY);
		await end(f, service, device, id);
		expect(text(secret)).toBe(ERASED);
	});

	it("goes to the first of two devices alone", async () => {
		const f = await setup();
		const second = await confirmed(f, "desktop");
		const service = f.create();
		const [id, another] = [add(f), add(f)];
		const slow = ready(service, second, id, OTHER);
		const secret = kept(f, slow.operation);
		const elsewhere = kept(f, ready(service, second, another, OTHER).operation);
		await accept(service, f.device, ready(service, f.device, id).signed);
		// It was opened as the provider's first key, which it no longer would be.
		expect([text(secret), text(elsewhere)]).toEqual([ERASED, OTHER]);
		expect(refusal(() => service.review(second.peer, slow.operation))).toEqual(stale);
		expect(await keyOf(f, id)).toBe(KEY);

		// One that replaces a key doesn't end another one: the last that is approved stands.
		const [first, last] = [ready(service, f.device, id, OTHER), ready(service, second, id, KEY)];
		await accept(service, f.device, first.signed);
		expect(await keyOf(f, id)).toBe(OTHER);
		await accept(service, second, last.signed);
		expect(await keyOf(f, id)).toBe(KEY);

		const both = [ready(service, f.device, id, OTHER), ready(service, second, id, KEY)] as const;
		const settled = await Promise.allSettled([
			accept(service, f.device, both[0].signed),
			accept(service, second, both[1].signed),
		]);
		// Each replaces a key, and in the end one of them stands.
		expect(settled.some(({ status }) => status === "fulfilled")).toBe(true);
		expect(credentials(f)).toEqual([`${id} provider-key`]);
		expect([KEY, OTHER]).toContain(await keyOf(f, id));
	});

	it("still counts while the PIN is checked, though its device asks again", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const { operation, signed } = ready(service, f.device, id);
		const work = accept(service, f.device, signed);
		const again = open(service, f.device, id);
		expect(await work).toEqual({ kind: "admin.v1", id: operation });
		expect(await keyOf(f, id)).toBe(KEY);
		// The second was opened for a provider without a key.
		expect(refusal(() => service.review(f.device.peer, again))).toEqual(stale);
	});

	it("goes with its provider after a wrong PIN too, though its device has asked again", async () => {
		const f = await setup();
		const service = f.create();
		const id = add(f);
		const { operation, signed } = ready(service, f.device, id);
		const secret = kept(f, operation);
		const work = refusalOf(accept(service, f.device, { ...signed, pin: "111222" }));
		open(service, f.device, id);
		expect(await work).toEqual(wrongPin);
		expect(text(secret)).toBe(KEY);
		nativeApprovals(f.session).get().providerKeys?.forget(id);
		expect(text(secret)).toBe(ERASED);
	});
});

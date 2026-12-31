import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Challenge, OperationReview } from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const { request } = await import("../api/device/route-helpers.ts");
const { deferred, provider } = await import("../credentials/helpers.ts");
const { nativeBinding } = await import("../lifecycle/session-helpers.ts");
const { envelope } = await import("../m4-pending-admin/fixture.ts");
const { native, serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");
const { openFakeDevice } = await import("../support/fake-device/client.ts");
const { MESSAGES } = await import("./instances-fixture.ts");
const { registerBeforeRemove } = await import("../../src/ai/instances/lifecycle.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { nativeAiInstances } = await import("../../src/lifecycle/session.ts");

const PATH = "/api/v1/ai/instances";
const KEYS = ["DYTEST-provider-key-one", "DYTEST-provider-key-two", "DYTEST-provider-key-three"];
const HOSTED = {
	name: "Messages",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "no-train",
	server: null,
};
const SERVER = {
	endpoint: "https://models.example.com/v1/chat/completions",
	format: "json_schema",
	allowPlaintextLan: false,
};
const OWN = {
	name: "Own server",
	pluginId: "ai-chat-completions",
	profile: "chat-completions-v1",
	model: "dytest-model",
	training: "may-train",
	server: SERVER,
};

const fixtures: ServiceFixture[] = [];
const hubs: NativeDeviceContext[] = [];
const kinds: (() => void)[] = [];
/** Everything that a hub sent or printed during a test. */
let seen: string[] = [];
beforeEach(() => {
	seen = [];
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((text) => {
			seen.push(String(text));
			return true;
		});
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const release of kinds.splice(0)) release();
	for (const hub of hubs.splice(0)) await hub.close();
	for (const f of fixtures.splice(0)) await f.close();
});

async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	return f;
}
/** The product's own device listener over the fixture's data folder. */
async function start(f: ServiceFixture): Promise<NativeDeviceContext> {
	await f.retire();
	for (const hub of hubs.splice(0)) await hub.close();
	const hub = await openNativeDeviceApi(
		{ folder: f.files.folder, nativeBinding, masterKey: f.files.key() },
		Object.freeze({ testUpstreams: false }),
	);
	hubs.push(hub);
	return hub;
}
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = f.create();
	const ids = [native.idOf(candidate)];
	const { id } = service.open(f.device.peer, { kind: "pair-confirm", ids, preset });
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}

type Reply = readonly [status: number, body: unknown];
/** One request on a TLS connection of its own, which the hub closes after its answer. */
async function ask(
	{ endpoint: { port, hid } }: NativeDeviceContext,
	device: FakeDeviceIdentity,
	method: string,
	target: string,
	body?: unknown,
): Promise<Reply> {
	const client = await openFakeDevice({ port, hid }, device);
	try {
		const bytes = Buffer.from(body === undefined ? "" : canonicalize(body));
		const headers =
			body === undefined
				? []
				: ["Content-Type: application/json", `Content-Length: ${bytes.byteLength}`];
		const chunks: Buffer[] = [];
		client.socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		const closed = new Promise((resolve) => client.socket.once("close", resolve));
		client.socket.write(request(port, method, target, headers, bytes));
		await closed;
		const reply = Buffer.concat(chunks).toString();
		seen.push(reply);
		const [head = "", text = ""] = reply.split("\r\n\r\n");
		return [Number(/^HTTP\/1\.1 ([0-9]{3}) /.exec(head)?.[1]), JSON.parse(text)];
	} finally {
		await client.close();
	}
}
async function answered<T>(reply: Promise<Reply>): Promise<T> {
	const [status, body] = await reply;
	expect([status, body]).toEqual([200, expect.anything()]);
	return body as T;
}
interface Listed {
	readonly id: string;
	readonly configurationRevision: number;
	readonly state: string;
}
const listed = async (hub: NativeDeviceContext, device: TestDevice): Promise<Listed[]> =>
	(await answered<{ instances: Listed[] }>(ask(hub, device, "GET", PATH))).instances;
async function saved(reply: Promise<Reply>): Promise<Listed> {
	const answer = await answered<{ outcome: string; instance: Listed }>(reply);
	expect(answer.outcome).toBe("saved");
	return answer.instance;
}
/** A provider's key from its request up to the signed answer, which only the PIN is missing from. */
async function ready(hub: NativeDeviceContext, device: TestDevice, instance: string, key = "") {
	const post = (target: string, body: object) =>
		ask(hub, device, "POST", `/device/v1/${target}`, body);
	const wanted = { kind: "tool.secret-set", ids: [instance] };
	const { id } = await answered<{ id: string }>(post("operations", wanted));
	const review = await answered<OperationReview>(
		ask(hub, device, "GET", `/device/v1/operations/${id}`),
	);
	const secret = () => post(`operations/${id}/secret`, { secret: key });
	expect(await secret()).toEqual([200, { id }]);
	expect(await secret()).toEqual([409, { code: "STALE" }]);
	const approve = async (pin?: string) =>
		post(
			"admin",
			envelope(
				await answered<Challenge>(post("challenges", { kind: "admin.v1", id })),
				device,
				pin,
			),
		);
	return { id, review, approve };
}
/** What the hub left in its folder: each provider's state and the key that its requests would use. */
async function stored(f: ServiceFixture): Promise<Record<string, [state: string, key: unknown]>> {
	for (const hub of hubs.splice(0)) await hub.close();
	const masterKey = f.files.key();
	const session: HubSession = await f.files.open({ masterKey });
	const vault = new CredentialVault(session.store, session.audit, masterKey);
	try {
		const { records } = nativeAiInstances(session);
		const left: Record<string, [string, unknown]> = {};
		for (const { id, state, credentialRef } of session.store.read((db) =>
			records.list(db, session.devices.state(db).ownerUserId ?? ""),
		))
			left[id] = [
				state,
				credentialRef &&
					(await vault.withCredential(
						credentialRef,
						provider(id),
						{ requestClass: "send" },
						(value) => value.kind === "provider-key" && value.key,
					)),
			];
		session.store.read((db) => {
			session.audit.verify(db);
			seen.push(session.audit.exportVerifiedJsonl(db).jsonl);
			for (const { name } of db.all<{ name: string }>(
				"SELECT name FROM main.sqlite_schema WHERE type='table'",
			))
				for (const row of db.all<Record<string, unknown>>(`SELECT * FROM main."${name}"`))
					for (const value of Object.values(row))
						seen.push(Buffer.isBuffer(value) ? value.toString("latin1") : String(value));
		});
		for (const entry of readdirSync(f.files.folder, { recursive: true, withFileTypes: true }))
			if (entry.isFile())
				seen.push(readFileSync(path.join(entry.parentPath, entry.name), "latin1"));
		return left;
	} finally {
		vault.destroy();
		await session.close();
	}
}
/** Whatever a hub answered, printed or kept, no key is in it. */
function expectNoKey(): void {
	const all = seen.join("\n");
	expect(all.length).toBeGreaterThan(10_000);
	for (const key of KEYS)
		for (const trace of [key, Buffer.from(key).toString("base64url")])
			expect(all.includes(trace), trace).toBe(false);
}

it("adds a provider, takes its key with the PIN, changes it and removes it", async () => {
	const f = await setup();
	const hub = await start(f);
	const { device } = f;
	expect(await listed(hub, device)).toEqual([]);
	const first = await saved(ask(hub, device, "POST", PATH, HOSTED));
	const second = await saved(ask(hub, device, "POST", PATH, OWN));
	expect(await listed(hub, device)).toEqual([first, second]);
	expect(first).toMatchObject({ endpoint: MESSAGES, configurationRevision: 1, state: "enabled" });

	const key = await ready(hub, device, first.id, KEYS[0]);
	expect(key.review).toMatchObject({
		kind: "tool.secret-set",
		subject: { intent: "set", instanceId: first.id, providerName: "Messages", endpoint: MESSAGES },
	});
	expect(await key.approve("111222")).toEqual([403, { code: "PIN_INVALID" }]);
	expect(await key.approve()).toEqual([200, { kind: "admin.v1", id: key.id }]);
	const again = await ready(hub, device, first.id, KEYS[1]);
	expect(again.review).toMatchObject({ subject: { intent: "replace" } });
	expect(await again.approve()).toEqual([200, { kind: "admin.v1", id: again.id }]);
	expect((await (await ready(hub, device, second.id, KEYS[2])).approve())[0]).toBe(200);

	const change = (id: string, body: object) => ask(hub, device, "PUT", `${PATH}/${id}`, body);
	const seenAt = { configurationRevision: 1 };
	expect(await saved(change(first.id, { ...seenAt, model: "dytest-other" }))).toEqual({
		...first,
		model: "dytest-other",
		configurationRevision: 2,
	});
	expect(await change(first.id, { ...seenAt, model: null })).toEqual([200, { outcome: "stale" }]);
	const server = { ...SERVER, endpoint: "https://other.example.com/v1/chat/completions" };
	expect(await saved(change(second.id, { ...seenAt, server }))).toMatchObject({
		endpoint: server.endpoint,
		configurationRevision: 2,
	});

	// The key stayed with the one address and went with the other.
	expect(await stored(f)).toEqual({
		[first.id]: ["enabled", KEYS[1]],
		[second.id]: ["enabled", null],
	});
	const next = await start(f);
	const remove = () => ask(next, device, "POST", `${PATH}/${first.id}/remove`);
	expect(await remove()).toEqual([200, { outcome: "removed", notices: [] }]);
	expect(await remove()).toEqual([200, { outcome: "removed", notices: [] }]);
	expect((await listed(next, device)).map(({ id }) => id)).toEqual([second.id]);
	expect(await stored(f)).toEqual({ [second.id]: ["enabled", null] });
	expectNoKey();
}, 120_000);

/** A credential kind of every hub that needs time before a provider may go. */
function slowKind() {
	const [asked, answer] = [deferred<void>(), deferred<string>()];
	const finish = vi.fn(() => {
		asked.resolve();
		return answer.promise;
	});
	kinds.push(registerBeforeRemove("example-kind", finish));
	return { finish, asked: asked.promise, answer: answer.resolve };
}

it("finishes a removal that takes longer than a device may wait", async () => {
	const f = await setup();
	const hub = await start(f);
	const { id } = await saved(ask(hub, f.device, "POST", PATH, OWN));
	const remove = () => ask(hub, f.device, "POST", `${PATH}/${id}/remove`);
	const kind = slowKind();
	expect(await remove()).toEqual([503, { code: "UNAVAILABLE" }]);
	kind.answer("revoke-unconfirmed");
	expect(await listed(hub, f.device)).toEqual([]);
	expect(await remove()).toEqual([200, { outcome: "removed", notices: ["revoke-unconfirmed"] }]);
	expect(kind.finish).toHaveBeenCalledTimes(1);
}, 120_000);

it("finishes a removal that outlasts the connection of its device", async () => {
	const f = await setup();
	const hub = await start(f);
	const { id } = await saved(ask(hub, f.device, "POST", PATH, OWN));
	const target = `${PATH}/${id}/remove`;
	const kind = slowKind();
	const { port, hid } = hub.endpoint;
	const client = await openFakeDevice({ port, hid }, f.device);
	client.socket.write(request(port, "POST", target));
	await kind.asked;
	await client.close();
	// By the time the hub answers on the next connection it has seen the end of this one.
	expect(await listed(hub, f.device)).toMatchObject([{ id, state: "removing" }]);
	kind.answer("revoke-unconfirmed");
	expect(await listed(hub, f.device)).toEqual([]);
	const removed = { outcome: "removed", notices: ["revoke-unconfirmed"] };
	expect(await ask(hub, f.device, "POST", target)).toEqual([200, removed]);
	expect(kind.finish).toHaveBeenCalledTimes(1);
}, 120_000);

it("lets only a desktop of the owner do any of it", async () => {
	const f = await setup();
	const phone = await confirmed(f, "mobile");
	const desktop = await confirmed(f, "desktop");
	const waiting = await f.candidate();
	const hub = await start(f);
	const { id } = await saved(ask(hub, f.device, "POST", PATH, HOSTED));
	const forbidden = [403, { code: "FORBIDDEN" }];
	for (const device of [phone, waiting])
		for (const [method, target, body] of [
			["POST", PATH, HOSTED],
			["PUT", `${PATH}/${id}`, { configurationRevision: 1, model: null }],
			["POST", `${PATH}/${id}/remove`, undefined],
			["POST", "/device/v1/operations", { kind: "tool.secret-set", ids: [id] }],
		] as const)
			expect(await ask(hub, device, method, target, body), `${method} ${target}`).toEqual(
				forbidden,
			);
	const own = await ready(hub, f.device, id, KEYS[0]);
	const [status] = await ask(hub, desktop, "POST", `/device/v1/operations/${own.id}/secret`, {
		secret: KEYS[1],
	});
	expect(status).toBe(404);
	expect(await listed(hub, desktop)).toMatchObject([{ id, configurationRevision: 1 }]);
	expect(await stored(f)).toEqual({ [id]: ["enabled", null] });
	expectNoKey();
}, 120_000);

it("keeps nothing of a key whose approval a change, a removal or the end of the hub overtook", async () => {
	const f = await setup();
	const hub = await start(f);
	const { device } = f;
	const [changed, removed, left] = [
		await saved(ask(hub, device, "POST", PATH, OWN)),
		await saved(ask(hub, device, "POST", PATH, OWN)),
		await saved(ask(hub, device, "POST", PATH, OWN)),
	];
	const stale = [409, { code: "STALE" }];
	const [first, second, third] = [
		await ready(hub, device, changed.id, KEYS[0]),
		await ready(hub, device, removed.id, KEYS[1]),
		await ready(hub, device, left.id, KEYS[2]),
	];
	await saved(
		ask(hub, device, "PUT", `${PATH}/${changed.id}`, { configurationRevision: 1, model: null }),
	);
	expect((await ask(hub, device, "POST", `${PATH}/${removed.id}/remove`))[0]).toBe(200);
	const review = (from: NativeDeviceContext, id: string) =>
		ask(from, device, "GET", `/device/v1/operations/${id}`);
	for (const { id } of [first, second]) expect(await review(hub, id)).toEqual(stale);
	const next = await start(f);
	expect(await review(next, third.id)).toEqual(stale);
	expect(await stored(f)).toEqual({
		[changed.id]: ["enabled", null],
		[left.id]: ["enabled", null],
	});
	expectNoKey();
}, 120_000);

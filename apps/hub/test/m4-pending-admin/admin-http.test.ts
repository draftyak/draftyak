import { once } from "node:events";
import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Challenge,
	checkApiErrorBytes,
	checkChallenge,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type DeviceStatus,
	type OperationReview,
	PairingWindow,
	type SignedEnvelope,
} from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { pairingEkm, pairingSas } from "@draftyak/protocol/pairing";
import { afterEach, expect, it } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import type { HubComposition } from "../../src/kernel/composition.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const {
	candidateRequest,
	exchange: converse,
	pairingRequest,
	PIN,
	request,
} = await import("../api/device/route-helpers.ts");
const { pairingExchange } = await import("../identity/original-session-admin-fixture.ts");
const { nativeBinding, sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { openFakeDevice } = await import("../support/fake-device/client.ts");
const { envelope, misSigned, SAS } = await import("./fixture.ts");
const { ACTION, finished, KIND, madeUpModule, subjectOf } = await import("./module-fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { OPERATION_AUTHORIZATION_BYTES } = await import(
	"../../src/api/device/authorization-route.ts"
);

const fixtures: Pick<ServiceFixture, "close">[] = [];
const hubs: NativeDeviceContext[] = [];
afterEach(async () => {
	for (const hub of hubs.splice(0)) await hub.close();
	for (const f of fixtures.splice(0)) await f.close();
});
async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	return f;
}
/** The product's own device API over a data folder, with an optional module's composition. */
async function start(
	files: Pick<SessionFixture, "folder" | "key">,
	composition?: HubComposition,
): Promise<NativeDeviceContext> {
	const startup = { folder: files.folder, nativeBinding, masterKey: files.key() };
	const hub = await openNativeDeviceApi(
		composition ? { ...startup, composition } : startup,
		Object.freeze({
			testUpstreams: false,
			...(composition ? { runtimeMode: "sidecar" as const } : {}),
		}),
	);
	hubs.push(hub);
	return hub;
}
async function serve(
	f: ServiceFixture,
	composition?: HubComposition,
): Promise<NativeDeviceContext> {
	await f.retire();
	return start(f.files, composition);
}
const routeOf = (route: string) => {
	const found = DEVICE_API_ROUTES.find(({ id }) => id === route);
	if (!found) throw new Error("DYTEST route missing");
	return found;
};
const pathOf = (route: string): string => routeOf(route).path;
const connect = ({ endpoint: { port, hid } }: NativeDeviceContext, device?: FakeDeviceIdentity) =>
	openFakeDevice({ port, hid }, device);

interface HttpReply {
	readonly status: number;
	readonly body: Buffer;
}
// The hub itself gives up on a request after ten seconds, so its own answer always comes first.
const REPLY_MS = 15_000;
/** The one complete reply on a connection, which the hub then closes. */
function exchange({ socket }: FakeDevice, bytes: Uint8Array): Promise<HttpReply> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => reject(new Error("DYTEST no reply in time")), REPLY_MS);
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.once("close", () => {
			clearTimeout(timer);
			const [head = "", body = ""] = Buffer.concat(chunks).toString("latin1").split("\r\n\r\n");
			const status = /^HTTP\/1\.1 ([0-9]{3}) /.exec(head)?.[1];
			if (!status || /^content-length: ([0-9]+)$/im.exec(head)?.[1] !== String(body.length))
				reject(new Error("DYTEST no complete reply"));
			else resolve({ status: Number(status), body: Buffer.from(body, "latin1") });
		});
		socket.write(bytes);
	});
}
function send(
	client: FakeDevice,
	method: "GET" | "POST",
	target: string,
	body?: unknown,
	headers: readonly string[] = [],
): Promise<HttpReply> {
	const bytes = Buffer.isBuffer(body)
		? body
		: Buffer.from(body === undefined ? "" : canonicalize(body));
	const sent =
		body === undefined
			? headers
			: ["Content-Type: application/json", `Content-Length: ${bytes.byteLength}`, ...headers];
	return exchange(client, request(client.socket.remotePort ?? 0, method, target, sent, bytes));
}
/** One request on a TLS connection of its own, as the approval window's native side sends it. */
async function ask(
	hub: NativeDeviceContext,
	device: FakeDeviceIdentity | undefined,
	...rest: Parameters<typeof send> extends [unknown, ...infer Rest] ? Rest : never
): Promise<HttpReply> {
	const client = await connect(hub, device);
	try {
		return await send(client, ...rest);
	} finally {
		await client.close();
	}
}
const post = (
	hub: NativeDeviceContext,
	device: TestDevice | undefined,
	route: string,
	body: unknown,
) => ask(hub, device, "POST", pathOf(route), body);
const review = (hub: NativeDeviceContext, device: TestDevice | undefined, id: string) =>
	ask(hub, device, "GET", pathOf("operation-review").replace("<id>", id));
async function answer<T>(route: string, reply: Promise<HttpReply>): Promise<T> {
	const { status, body } = await reply;
	expect([status, body.toString()]).toEqual([200, expect.any(String)]);
	expect(checkRouteResponseBytes(route, body)).toBe(true);
	return JSON.parse(body.toString()) as T;
}
async function refused(reply: Promise<HttpReply>, status: number, code: string): Promise<void> {
	const got = await reply;
	expect([got.status, JSON.parse(got.body.toString())]).toEqual([status, { code }]);
	expect(checkApiErrorBytes(got.body, status)).toBe(true);
}
/** The new PIN, on the one route that takes the secret of an operation. */
const sendSecret = (
	hub: NativeDeviceContext,
	device: TestDevice | undefined,
	id: string,
	secret: unknown = { secret: NEW_PIN },
) => ask(hub, device, "POST", pathOf("operation-secret").replace("<id>", id), secret);
const modeFull = (account: string) => ({ kind: "account.mode-full", ids: [account] });
const PIN_CHANGE = { kind: "security.pin-change", ids: [] };
const NEW_PIN = "482915730284";
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = f.create({ pairConfirmSas: () => SAS });
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(candidate)],
		preset,
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
async function open(
	hub: NativeDeviceContext,
	device: TestDevice,
	wanted: string | object,
): Promise<string> {
	const operation = typeof wanted === "string" ? modeFull(wanted) : wanted;
	return (
		await answer<{ id: string }>("new-operation", post(hub, device, "new-operation", operation))
	).id;
}
/** What the hub left in its folder: the account's mode and whether the operation was spent. */
async function stored(f: ServiceFixture, account: string, id: string) {
	for (const hub of hubs.splice(0)) await hub.close();
	const session = await f.files.open({ masterKey: f.files.key() });
	try {
		return session.store.read((db) => ({
			mode: db.get<{ mode: string }>(
				"SELECT json_extract(account_json,'$.mode') AS mode FROM main.accounts WHERE id=?",
				[account],
			)?.mode,
			spent: db.get<{ spent: number }>(
				"SELECT consumed_at IS NOT NULL AS spent FROM main.pending_admin_operations WHERE id=?",
				[id],
			)?.spent,
		}));
	} finally {
		await session.close();
	}
}

it("takes an account to full mode once, with every step on its own connection", async () => {
	const f = await setup();
	const account = f.createAccount();
	const hub = await serve(f);
	const id = await open(hub, f.device, account);
	const shown = await answer<OperationReview>("operation-review", review(hub, f.device, id));
	expect(shown).toMatchObject({
		id,
		kind: "account.mode-full",
		subject: { account, address: "dytest-owner@example.invalid" },
	});
	const wanted = { kind: "admin.v1", id } as const;
	const challenge = async (): Promise<Challenge> => {
		const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", wanted));
		expect(
			checkChallenge(issued, shown, wanted, {
				hub: hub.endpoint.hid,
				device: native.idOf(f.device),
			}),
		).toBe(true);
		return issued;
	};
	for (const [change, code] of [
		[(signed: SignedEnvelope) => ({ ...signed, pin: "111111" }), "PIN_INVALID"],
		[misSigned, "SIGNATURE_INVALID"],
	] as const) {
		const signed = envelope(await challenge(), f.device);
		await refused(post(hub, f.device, "admin", change(signed)), 403, code);
		await refused(post(hub, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	}

	const signed = envelope(await challenge(), f.device);
	expect(await answer("admin", post(hub, f.device, "admin", signed))).toEqual(wanted);
	await refused(post(hub, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	await refused(review(hub, f.device, id), 409, "STALE");
	await refused(post(hub, f.device, "challenge", wanted), 409, "STALE");
	expect(await stored(f, account, id)).toEqual({ mode: "full", spent: 1 });
});

it("changes the PIN once, after which the old one approves and opens nothing", async () => {
	const f = await setup();
	const accounts = [f.createAccount(), f.createAccount()] as const;
	const before = await serve(f);
	const id = await open(before, f.device, PIN_CHANGE);
	const shown = await answer<OperationReview>("operation-review", review(before, f.device, id));
	expect(shown).toMatchObject({
		id,
		kind: "security.pin-change",
		subject: { scope: "pin", pinVersion: 1 },
	});
	const wanted = { kind: "admin.v1", id } as const;
	await refused(post(before, f.device, "challenge", wanted), 409, "STALE");
	expect(await answer("operation-secret", sendSecret(before, f.device, id))).toEqual({ id });
	await refused(sendSecret(before, f.device, id, { secret: "555555" }), 409, "STALE");
	const challenge = await answer<Challenge>(
		"challenge",
		post(before, f.device, "challenge", wanted),
	);
	expect(
		checkChallenge(challenge, shown, wanted, {
			hub: before.endpoint.hid,
			device: native.idOf(f.device),
		}),
	).toBe(true);
	const signed = envelope(challenge, f.device);
	expect(await answer("admin", post(before, f.device, "admin", signed))).toEqual(wanted);
	await refused(sendSecret(before, f.device, id), 409, "STALE");

	/** A pairing window and an account approval, both asked for with this PIN. */
	const use = async (hub: NativeDeviceContext, account: string, pin: string, right: boolean) => {
		const opener = await connect(hub, f.device);
		try {
			const asked = Buffer.from(canonicalize({ role: "device", pin }));
			const opened = await converse(opener, pairingRequest(hub.endpoint.port, asked), right);
			const target = { kind: "admin.v1", id: await open(hub, f.device, account) };
			const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", target));
			const approved = await post(hub, f.device, "admin", envelope(issued, f.device, pin));
			for (const { status, body } of [opened, approved])
				expect([status, JSON.parse(body.toString()).code]).toEqual(
					right ? [200, undefined] : [403, "PIN_INVALID"],
				);
		} finally {
			await opener.close();
		}
	};
	await use(before, accounts[0], PIN, false);
	await use(before, accounts[0], NEW_PIN, true);
	for (const hub of hubs.splice(0)) await hub.close();
	const after = await start(f.files);
	await use(after, accounts[1], PIN, false);
	await use(after, accounts[1], NEW_PIN, true);
});

it("takes a secret only from the desktop that opened a change, in the contract's shape", async () => {
	const f = await setup();
	const account = f.createAccount();
	const desktop = await confirmed(f, "desktop");
	const hub = await serve(f);
	const id = await open(hub, f.device, PIN_CHANGE);
	const other = await open(hub, f.device, account);
	const target = pathOf("operation-secret");
	await refused(sendSecret(hub, desktop, id), 404, "NOT_FOUND");
	await refused(sendSecret(hub, f.device, other), 404, "NOT_FOUND");
	await refused(sendSecret(hub, f.device, newId()), 404, "NOT_FOUND");
	for (const body of [
		{},
		{ secret: "" },
		{ secret: "12345" },
		{ secret: "482915a" },
		{ secret: 482915 },
		{ secret: NEW_PIN, pin: PIN },
		Buffer.alloc(32_768, 0x20),
	])
		await refused(sendSecret(hub, f.device, id, body), 400, "INVALID_REQUEST");
	await refused(sendSecret(hub, f.device, id, Buffer.alloc(32_769, 0x20)), 413, "TOO_LARGE");
	await refused(sendSecret(hub, f.device, "not-an-id"), 400, "INVALID_REQUEST");
	await refused(ask(hub, f.device, "GET", target.replace("<id>", id)), 400, "INVALID_REQUEST");
	await refused(post(hub, f.device, "challenge", { kind: "admin.v1", id }), 409, "STALE");
	expect(await answer("operation-secret", sendSecret(hub, f.device, id))).toEqual({ id });
});

it("confirms a device that paired through a window, by the digits both sides work out", async () => {
	const f = await setup();
	const hub = await serve(f);
	const { port } = hub.endpoint;
	// The window lasts as long as the connection that opened it.
	const [opener, phone] = [await connect(hub, f.device), await connect(hub)];
	try {
		const asked = Buffer.from(canonicalize({ role: "device", pin: PIN }));
		const opened = await converse(opener, pairingRequest(port, asked), true);
		const { pairingCode } = PairingWindow.parse(JSON.parse(opened.body.toString()));
		const { claim, reveal } = pairingExchange(phone, pairingCode);
		const claimed = await converse(phone, candidateRequest(port, "claim", claim), true);
		const { deviceId, nh } = JSON.parse(claimed.body.toString());
		const { pid, nd } = JSON.parse(reveal.toString());
		const digits = pairingSas(
			pairingEkm(phone.socket, pid),
			Buffer.from(nd, "base64url"),
			Buffer.from(nh, "base64url"),
		);
		expect((await converse(phone, candidateRequest(port, "reveal", reveal))).status).toBe(204);

		const ids = [deviceId];
		const asks = { kind: "pair-confirm", ids, preset: "mobile" };
		const { id } = await answer<{ id: string }>(
			"new-operation",
			post(hub, f.device, "new-operation", asks),
		);
		const shown = await answer<OperationReview>("operation-review", review(hub, f.device, id));
		expect(shown.subject).toMatchObject({ candidate: deviceId, preset: "mobile", sas: digits });
		const wanted = { kind: "pair-confirm.v1", id };
		const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", wanted));
		const signed = envelope(issued, f.device);
		const status = () => answer<DeviceStatus>("status", ask(hub, phone, "GET", pathOf("status")));
		expect(await status()).toMatchObject({ deviceId, confirmed: false });
		expect(
			await answer("pair-confirmation", post(hub, f.device, "pair-confirmation", signed)),
		).toEqual(wanted);
		expect(await status()).toMatchObject({ deviceId, confirmed: true });
	} finally {
		await phone.close();
		await opener.close();
	}
});

it("serves an operation only to the desktop that opened it", async () => {
	const f = await setup();
	const account = f.createAccount();
	const desktop = await confirmed(f, "desktop");
	const hub = await serve(f);
	const id = await open(hub, f.device, account);
	const wanted = { kind: "admin.v1", id };
	const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", wanted));

	await refused(review(hub, desktop, id), 404, "NOT_FOUND");
	await refused(post(hub, desktop, "challenge", wanted), 404, "NOT_FOUND");
	await refused(post(hub, desktop, "admin", envelope(issued, desktop)), 409, "CHALLENGE_INVALID");
	expect(await stored(f, account, id)).toEqual({ mode: "read_only", spent: 0 });
});

it("refuses a phone, a waiting and an unknown device on all seven routes before it reads a body", async () => {
	const f = await setup();
	const account = f.createAccount();
	const phone = await confirmed(f, "mobile");
	const waiting = await f.candidate();
	const hub = await serve(f);
	const id = await open(hub, f.device, account);
	const wanted = { kind: "admin.v1", id };
	const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", wanted));
	for (const device of [phone, waiting, undefined]) {
		const signed = envelope(issued, device ?? phone);
		for (const [route, body] of [
			["new-operation", modeFull(account)],
			["operation-review", undefined],
			["challenge", wanted],
			["send-approval", signed],
			["pair-confirmation", signed],
			["admin", signed],
			["operation-secret", { secret: NEW_PIN }],
		] as const) {
			const { method, path, requestBytes } = routeOf(route);
			for (const sent of [body, Buffer.alloc(requestBytes + 1, 0x20)])
				await refused(ask(hub, device, method, path.replace("<id>", id), sent), 403, "FORBIDDEN");
		}
	}
	expect(await stored(f, account, id)).toEqual({ mode: "read_only", spent: 0 });
});

it("refuses what it can't read or approve, with the contract's codes", async () => {
	const f = await setup();
	const account = f.createAccount();
	const candidate = await f.candidate();
	const hub = await serve(f);
	const operations = pathOf("new-operation");
	const refuses = async (
		status: number,
		code: string,
		method: "GET" | "POST",
		target: string,
		body?: unknown,
		headers?: readonly string[],
	) => refused(ask(hub, f.device, method, target, body, headers), status, code);

	await refuses(400, "INVALID_REQUEST", "POST", operations, { kind: "data.export", ids: [] });
	await refuses(400, "INVALID_REQUEST", "POST", operations, { ...modeFull(account), url: "/" });
	await refuses(400, "INVALID_REQUEST", "POST", operations);
	await refuses(400, "INVALID_REQUEST", "GET", operations);
	await refuses(400, "INVALID_REQUEST", "GET", `${operations}/not-an-id`);
	await refuses(400, "INVALID_REQUEST", "POST", `${operations}/${account}`, {});
	await refuses(400, "INVALID_REQUEST", "GET", `${operations}/${account}`, {});
	await refuses(404, "NOT_FOUND", "GET", `${operations}/${account}`);
	await refuses(404, "NOT_FOUND", "POST", operations, {
		kind: "pair-confirm",
		ids: [native.idOf(candidate)],
		preset: "mobile",
	});
	await refuses(403, "FORBIDDEN", "POST", operations, modeFull(account), [
		"Origin: https://127.0.0.1",
	]);
	await refuses(413, "TOO_LARGE", "POST", operations, Buffer.alloc(4097, 0x20));
	await refuses(413, "TOO_LARGE", "POST", pathOf("challenge"), Buffer.alloc(1025, 0x20));
	for (const route of ["send-approval", "pair-confirmation", "admin"]) {
		await refuses(400, "INVALID_REQUEST", "POST", pathOf(route), Buffer.alloc(32_768, 0x20));
		await refuses(413, "TOO_LARGE", "POST", pathOf(route), Buffer.alloc(32_769, 0x20));
	}
	for (const route of ["login", "consent", "agent-session"])
		await refuses(404, "NOT_FOUND", "POST", pathOf(route), {});
});

it("starts on a hub that has no owner yet and refuses a device it doesn't know", async () => {
	const files = sessionFixture("draftyak-pending-admin-");
	fixtures.push({ close: () => files.remove() });
	const hub = await start(files);
	await refused(post(hub, undefined, "new-operation", modeFull(newId())), 403, "FORBIDDEN");
	await refused(review(hub, undefined, newId()), 403, "FORBIDDEN");
});

it("keeps no pending operation or challenge across a restart", async () => {
	const f = await setup();
	const account = f.createAccount();
	const before = await serve(f);
	const id = await open(before, f.device, account);
	const wanted = { kind: "admin.v1", id };
	const signed = envelope(
		await answer<Challenge>("challenge", post(before, f.device, "challenge", wanted)),
		f.device,
	);
	// A client that never answers the close of its event stream makes the hub's own close take longer.
	const silent = await connect(before, f.device);
	const upgrade = [
		"Upgrade: websocket",
		"Sec-WebSocket-Version: 13",
		`Sec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}`,
		"Sec-WebSocket-Protocol: draftyak.events.v1",
	];
	silent.socket.write(
		Buffer.from(
			request(before.endpoint.port, "GET", pathOf("events"), upgrade)
				.toString("latin1")
				.replace("Connection: close", "Connection: Upgrade"),
			"latin1",
		),
	);
	const [switched] = await once(silent.socket, "data");
	expect(switched.toString("latin1")).toMatch(/^HTTP\/1\.1 101 /);
	// The hub usually closes while it still checks the PIN of this approval.
	const client = await connect(before, f.device);
	const late = send(client, "POST", pathOf("admin"), signed).then(
		({ status }) => status,
		() => "cut off",
	);
	await delay(10);
	await before.close();
	const answered = await late;
	await client.close();
	await silent.close();
	const after = await serve(f);
	await refused(post(after, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	await refused(review(after, f.device, id), 409, "STALE");
	await refused(post(after, f.device, "challenge", wanted), 409, "STALE");
	const untouched = { mode: "read_only", spent: 0 };
	const approved = { mode: "full", spent: 1 };
	// An approval happens as a whole or not at all, and only a lost answer leaves open which.
	const possible: Readonly<Record<string, readonly unknown[]>> = {
		200: [approved],
		503: [untouched],
		"cut off": [untouched, approved],
	};
	expect(possible[answered]).toContainEqual(await stored(f, account, id));
});

const authorizationPath = (id: string): string => `/device/v1/ai/${id}/authorization`;
/** A review of the made-up module's operation and the owner's signed answer to it. */
async function reviewed(hub: NativeDeviceContext, device: TestDevice, instance: string) {
	const asked = { kind: KIND, ids: [instance] };
	const { id } = await answer<{ id: string }>(
		"new-operation",
		post(hub, device, "new-operation", asked),
	);
	const shown = await answer<OperationReview>("operation-review", review(hub, device, id));
	const wanted = { kind: "admin.v1", id } as const;
	const issued = await answer<Challenge>("challenge", post(hub, device, "challenge", wanted));
	const facts = { hub: hub.endpoint.hid, device: native.idOf(device) };
	expect(checkChallenge(issued, shown, wanted, facts)).toBe(true);
	return { id, shown, wanted, signed: envelope(issued, device) };
}

it("approves a composed module's operation and sends exactly what the module says about it", async () => {
	const f = await setup();
	let given: { status: number; body: Record<string, unknown> } | undefined;
	const module = madeUpModule(f.files, { authorization: () => given });
	const hub = await serve(f, module.composition);
	const [instance, device] = [newId(), native.idOf(f.device)];
	const { id, shown, wanted, signed } = await reviewed(hub, f.device, instance);
	expect(shown).toMatchObject({ id, kind: KIND, subject: subjectOf(instance) });
	expect(module.ops).toEqual([]);
	expect(await answer("admin", post(hub, f.device, "admin", signed))).toEqual(wanted);
	const approval = { device, approvedAt: expect.any(Number), subject: subjectOf(instance) };
	expect(module.ops).toEqual([{ id, kind: KIND, ids: [instance], approval }]);

	const longest = "x".repeat(OPERATION_AUTHORIZATION_BYTES - canonicalize({ text: "" }).length);
	const next = () => ask(hub, f.device, "GET", authorizationPath(id));
	for (const [status, body] of [
		[200, { until: 5, address: "https://example.invalid/next" }],
		[200, { text: longest }],
		[409, { code: "DYTEST_BUSY" }],
	] as const) {
		given = { status, body };
		const reply = await next();
		expect([reply.status, reply.body.toString()]).toEqual([status, canonicalize(body)]);
	}
	expect(module.asked.slice(1)).toEqual(Array(3).fill(["authorization", id, device]));
	for (const broken of [undefined, { status: 200, body: { text: `${longest}x` } }]) {
		given = broken;
		await refused(next(), 503, "UNAVAILABLE");
	}
});

it("asks the module only for a confirmed admin device and a well-formed request", async () => {
	const f = await setup();
	const module = madeUpModule(f.files);
	const phone = await confirmed(f, "mobile");
	const waiting = await f.candidate();
	const id = newId();
	const plain = await serve(f);
	await refused(ask(plain, f.device, "GET", authorizationPath(id)), 404, "NOT_FOUND");
	await plain.close();
	const hub = await start(f.files, module.composition);
	for (const device of [phone, waiting, undefined])
		await refused(ask(hub, device, "GET", authorizationPath(id)), 403, "FORBIDDEN");
	for (const [method, target, body] of [
		["GET", authorizationPath("not-an-id"), undefined],
		["GET", authorizationPath(id.toLowerCase()), undefined],
		["POST", authorizationPath(id), undefined],
		["GET", authorizationPath(id), {}],
	] as const)
		await refused(ask(hub, f.device, method, target, body), 400, "INVALID_REQUEST");
	for (const target of [
		authorizationPath(""),
		`${authorizationPath(id)}/`,
		`${authorizationPath(id)}?id=${id}`,
		authorizationPath(`${id}/${id}`),
	])
		await refused(ask(hub, f.device, "GET", target), 404, "NOT_FOUND");
	expect(module.asked).toEqual([]);
	await refused(ask(hub, f.device, "GET", authorizationPath(id)), 404, "NOT_FOUND");
	expect(module.asked).toEqual([["authorization", id, native.idOf(f.device)]]);
});

it("runs no approved operation after a restart", async () => {
	const f = await setup();
	let image = "";
	const { composition, ops } = madeUpModule(f.files, {
		run() {
			// What a hub that stops right here, before the operation does anything, leaves on the disk.
			image = f.files.scratch();
			for (const name of ["draftyak.db", "draftyak.db-wal"])
				if (existsSync(path.join(f.files.folder, name)))
					copyFileSync(path.join(f.files.folder, name), path.join(image, name));
			return finished();
		},
	});
	const hub = await serve(f, composition);
	const { id, wanted, signed } = await reviewed(hub, f.device, newId());
	await answer("admin", post(hub, f.device, "admin", signed));
	expect(ops).toHaveLength(1);
	await hub.close();

	const files = { folder: image, key: () => f.files.key() };
	const after = madeUpModule(f.files);
	const next = await start(files, after.composition);
	await refused(review(next, f.device, id), 409, "STALE");
	await refused(post(next, f.device, "challenge", wanted), 409, "STALE");
	await refused(post(next, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	await next.close();
	expect([after.ops, after.asked]).toEqual([[], []]);
	const { composition: last } = madeUpModule(f.files);
	const session = await f.files.open({ folder: image, composition: last });
	const log = session.store.read((db) => session.audit.exportVerifiedJsonl(db).jsonl);
	expect(log.split("\n").filter((line) => line.includes(id))).toEqual([
		expect.stringContaining(`${ACTION}.approved`),
	]);
});

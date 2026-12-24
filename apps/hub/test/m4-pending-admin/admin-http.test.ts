import { setTimeout as delay } from "node:timers/promises";
import {
	type Challenge,
	checkApiErrorBytes,
	checkChallenge,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import type { HttpReply } from "../api/device/route-helpers.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDevice } from "../support/fake-device/client.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const { exchange, request } = await import("../api/device/route-helpers.ts");
const { nativeBinding, sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { openFakeDevice } = await import("../support/fake-device/client.ts");
const { envelope, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");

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
/** The product's own device API over a data folder. */
async function start(files: SessionFixture): Promise<NativeDeviceContext> {
	const hub = await openNativeDeviceApi(
		{ folder: files.folder, nativeBinding, masterKey: files.key() },
		Object.freeze({ testUpstreams: false }),
	);
	hubs.push(hub);
	return hub;
}
async function serve(f: ServiceFixture): Promise<NativeDeviceContext> {
	await f.retire();
	return start(f.files);
}
const pathOf = (route: string): string => {
	const found = DEVICE_API_ROUTES.find(({ id }) => id === route);
	if (!found) throw new Error("DYTEST route missing");
	return found.path;
};
const connect = ({ endpoint: { port, hid } }: NativeDeviceContext, device?: TestDevice) =>
	openFakeDevice({ port, hid }, device);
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
	device: TestDevice | undefined,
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
const modeFull = (account: string) => ({ kind: "account.mode-full", ids: [account] });
async function open(
	hub: NativeDeviceContext,
	device: TestDevice,
	account: string,
): Promise<string> {
	return (
		await answer<{ id: string }>(
			"new-operation",
			post(hub, device, "new-operation", modeFull(account)),
		)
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
	const first = await challenge();
	await refused(
		post(hub, f.device, "admin", envelope(first, f.device, "111111")),
		403,
		"PIN_INVALID",
	);
	await refused(post(hub, f.device, "admin", envelope(first, f.device)), 409, "CHALLENGE_INVALID");

	const signed = envelope(await challenge(), f.device);
	expect(await answer("admin", post(hub, f.device, "admin", signed))).toEqual(wanted);
	await refused(post(hub, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	await refused(review(hub, f.device, id), 409, "STALE");
	await refused(post(hub, f.device, "challenge", wanted), 409, "STALE");
	expect(await stored(f, account, id)).toEqual({ mode: "full", spent: 1 });
});

it("serves an operation only to the desktop that opened it", async () => {
	const f = await setup();
	const account = f.createAccount();
	const confirmed = async (preset: ConfirmationPreset): Promise<TestDevice> => {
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
	};
	const desktop = await confirmed("desktop");
	const phone = await confirmed("mobile");
	const waiting = await f.candidate();
	const hub = await serve(f);
	const id = await open(hub, f.device, account);
	const wanted = { kind: "admin.v1", id };
	const issued = await answer<Challenge>("challenge", post(hub, f.device, "challenge", wanted));

	await refused(review(hub, desktop, id), 404, "NOT_FOUND");
	await refused(post(hub, desktop, "challenge", wanted), 404, "NOT_FOUND");
	await refused(post(hub, desktop, "admin", envelope(issued, desktop)), 409, "CHALLENGE_INVALID");
	for (const device of [phone, waiting, undefined]) {
		await refused(post(hub, device, "new-operation", modeFull(account)), 403, "FORBIDDEN");
		await refused(review(hub, device, id), 403, "FORBIDDEN");
		await refused(post(hub, device, "challenge", wanted), 403, "FORBIDDEN");
		await refused(post(hub, device, "admin", envelope(issued, device ?? phone)), 403, "FORBIDDEN");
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
	// The hub closes while it still checks the PIN of this approval.
	const client = await connect(before, f.device);
	const late = send(client, "POST", pathOf("admin"), signed).then(
		({ status }) => status,
		() => "cut off",
	);
	await delay(10);
	await before.close();
	expect([503, "cut off"]).toContain(await late);
	await client.close();
	const after = await serve(f);
	await refused(post(after, f.device, "admin", signed), 409, "CHALLENGE_INVALID");
	await refused(review(after, f.device, id), 409, "STALE");
	await refused(post(after, f.device, "challenge", wanted), 409, "STALE");
	expect(await stored(f, account, id)).toEqual({ mode: "read_only", spent: 0 });
});

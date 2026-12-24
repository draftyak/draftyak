import { randomBytes } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it } from "vitest";
import { createNativeAccountReads } from "../../src/api/accounts.ts";
import {
	createNativeApiRouter,
	type NativeApiErrorCode,
	type NativeApiResponse,
} from "../../src/api/router.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { bootstrap, device, idOf, owner } from "../authz/native-fixture.ts";
import {
	closeSessionTransport,
	nativeBinding,
	sessionFixture,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";
import { closeNativeApis, openNativeApi, seedAccounts } from "./native-api-fixture.ts";

const SETTINGS_PATH = "/api/v1/settings";
const ACCOUNTS_PATH = "/api/v1/accounts";
const SETTINGS = {
	zone: "America/Chicago",
	workingHours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
};
const OTHER = {
	zone: "Europe/Paris",
	workingHours: { days: ["tue", "thu"], start: "12:30", end: "15:00" },
};
const encode = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value));

function responded(response: NativeApiResponse, status: number, text: string): void {
	expect(response.status).toBe(status);
	expect(Object.isFrozen(response)).toBe(true);
	expect(Buffer.from(response.body).toString("utf8")).toBe(text);
}
function ok(response: NativeApiResponse, value: unknown): void {
	responded(response, 200, canonicalize(value));
}
function refused(response: NativeApiResponse, status: number, code: NativeApiErrorCode): void {
	responded(response, status, `{"code":"${code}"}`);
}

interface Untouchable {
	readonly value: never;
	readonly touches: () => number;
}

/** A Proxy that counts and refuses every operation on it. */
function untouchable(target: object = {}): Untouchable {
	let touches = 0;
	const traps = new Proxy(
		{},
		{
			get() {
				touches++;
				throw new Error("DYTEST request data was touched");
			},
		},
	);
	return { value: new Proxy(target, traps) as never, touches: () => touches };
}

afterEach(closeNativeApis);

it("answers in canonical JSON from a new buffer every time", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const router = createNativeApiRouter(f.session);
	const record = createNativeAccountReads(f.session).get(peer, id);
	const saved = router.dispatch(peer, "PUT", SETTINGS_PATH, encode(SETTINGS));
	ok(saved, SETTINGS);
	saved.body.fill(0);
	for (const [route, value] of [
		[SETTINGS_PATH, SETTINGS],
		[ACCOUNTS_PATH, { accounts: [record], nextId: null }],
		[`${ACCOUNTS_PATH}/${id}`, record],
	] as const) {
		router.dispatch(peer, "GET", route, undefined).body.fill(0);
		ok(router.dispatch(peer, "GET", route, undefined), value);
	}
	router.dispatch(peer, "PUT", SETTINGS_PATH, undefined).body.fill(0);
	refused(router.dispatch(peer, "PUT", SETTINGS_PATH, undefined), 400, "INVALID_REQUEST");
	ok(router.dispatch(peer, "GET", SETTINGS_PATH, undefined), SETTINGS);
});

it("refuses forged peers on every route without touching them", async () => {
	const f = await openNativeApi();
	const client = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const router = createNativeApiRouter(f.session);
	const wrapped = untouchable(client.peer);
	const forgeries: unknown[] = [
		Object.freeze({
			deviceId: idOf(client),
			userId: owner(f.native),
			capabilities: ["read", "admin"],
			nativeOnly: true,
		}),
		Object.create(null),
		undefined,
		wrapped.value,
	];
	for (const forged of forgeries as NativeDevicePeer[]) {
		for (const route of [SETTINGS_PATH, ACCOUNTS_PATH, `${ACCOUNTS_PATH}/${id}`])
			refused(router.dispatch(forged, "GET", route, undefined), 403, "FORBIDDEN");
		refused(router.dispatch(forged, "PUT", SETTINGS_PATH, encode(SETTINGS)), 403, "FORBIDDEN");
	}
	expect(wrapped.touches()).toBe(0);
	refused(router.dispatch(client.peer, "GET", SETTINGS_PATH, undefined), 404, "NOT_FOUND");
});

it("answers other methods and paths with NOT_FOUND and never touches their bodies", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const router = createNativeApiRouter(f.session);
	const body = untouchable();
	for (const method of ["POST", "DELETE", "PATCH", "OPTIONS", "get", "put", ""])
		refused(router.dispatch(peer, method, SETTINGS_PATH, body.value), 404, "NOT_FOUND");
	for (const route of [
		"/api/v1/approve",
		"/api/v1/send",
		"/api/v1/admin",
		"/api/v1/login",
		"/device/v1/pair",
		"/device/v1/approve",
		"/login",
		"/consent",
		`${SETTINGS_PATH}?admin=true`,
		`${SETTINGS_PATH}/`,
		`${ACCOUNTS_PATH}-export`,
		`${ACCOUNTS_PATH}2`,
		`${ACCOUNTS_PATH}.export`,
		`${ACCOUNTS_PATH}~export`,
	])
		for (const method of ["GET", "PUT"])
			refused(router.dispatch(peer, method, route, body.value), 404, "NOT_FOUND");
	const text = untouchable();
	for (const value of [undefined, null, 7, text.value] as unknown as string[]) {
		refused(router.dispatch(peer, value, SETTINGS_PATH, body.value), 400, "INVALID_REQUEST");
		refused(router.dispatch(peer, "GET", value, body.value), 400, "INVALID_REQUEST");
	}
	expect(body.touches() + text.touches()).toBe(0);
	refused(router.dispatch(peer, "GET", SETTINGS_PATH, undefined), 404, "NOT_FOUND");
});

it("refuses account requests in any but their exact form", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const router = createNativeApiRouter(f.session);
	const encoded = `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
	for (const route of [
		`${ACCOUNTS_PATH}?`,
		`${ACCOUNTS_PATH}?afterId=`,
		`${ACCOUNTS_PATH}?afterId=null`,
		`${ACCOUNTS_PATH}?limit=100`,
		`${ACCOUNTS_PATH}?afterId=${id}&afterId=${id}`,
		`${ACCOUNTS_PATH}?afterId=${id}&extra=1`,
		`${ACCOUNTS_PATH}?afterId=${encoded}`,
		`${ACCOUNTS_PATH}?afterId=${id.toLowerCase()}`,
		`${ACCOUNTS_PATH}/`,
		`${ACCOUNTS_PATH}//${id}`,
		`${ACCOUNTS_PATH}/${id}/`,
		`${ACCOUNTS_PATH}/${id}?afterId=${id}`,
		`${ACCOUNTS_PATH}/${encoded}`,
		`${ACCOUNTS_PATH}/${id.toLowerCase()}`,
		`${ACCOUNTS_PATH}/..`,
		`${ACCOUNTS_PATH}#fragment`,
		`${ACCOUNTS_PATH}\\${id}`,
		`${ACCOUNTS_PATH}/\u0000`,
		`${ACCOUNTS_PATH}/${"0".repeat(1024)}`,
	])
		refused(router.dispatch(peer, "GET", route, undefined), 400, "INVALID_REQUEST");
	for (const route of [ACCOUNTS_PATH, `${ACCOUNTS_PATH}/${id}`]) {
		for (const method of ["POST", "PUT", "DELETE", "get", ""])
			refused(router.dispatch(peer, method, route, undefined), 400, "INVALID_REQUEST");
		for (const body of [new Uint8Array(), encode({})])
			refused(router.dispatch(peer, "GET", route, body), 400, "INVALID_REQUEST");
	}
	for (const route of [`${ACCOUNTS_PATH}/${id}`, `${ACCOUNTS_PATH}?afterId=${id}`])
		expect(router.dispatch(peer, "GET", route, undefined).status).toBe(200);
});

it("reports corrupted rows as unavailable without echoing them", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const router = createNativeApiRouter(f.session);
	ok(router.dispatch(peer, "PUT", SETTINGS_PATH, encode(SETTINGS)), SETTINGS);
	const corrupt = JSON.stringify({ zone: "DYTEST-corrupt-row" });
	f.session.store.write((tx) => {
		tx.run("UPDATE owner_settings SET settings_json=? WHERE user_id=?", [corrupt, owner(f.native)]);
		tx.run("UPDATE accounts SET account_json=? WHERE id=?", [corrupt, id]);
	});
	for (const route of [SETTINGS_PATH, ACCOUNTS_PATH, `${ACCOUNTS_PATH}/${id}`])
		refused(router.dispatch(peer, "GET", route, undefined), 503, "UNAVAILABLE");
});

it("serves the same data from the compiled Hub", async () => {
	const built: typeof import("../../src/index.ts") = await import(
		pathToFileURL(path.resolve(import.meta.dirname, "../../dist/index.mjs")).href
	);
	const bytes = randomBytes(32);
	const f = await openNativeApi(sessionFixture("draftyak-native-api-"), new MasterKey(bytes));
	const client = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const source = createNativeApiRouter(f.session);
	ok(source.dispatch(client.peer, "PUT", SETTINGS_PATH, encode(SETTINGS)), SETTINGS);
	const routes = [SETTINGS_PATH, ACCOUNTS_PATH, `${ACCOUNTS_PATH}/${id}`];
	const expected = routes.map((route) => source.dispatch(client.peer, "GET", route, undefined));
	expect(expected.map(({ status }) => status)).toEqual([200, 200, 200]);
	await closeSessionTransport(f.native);
	await f.session.close();

	const key = new built.MasterKey(bytes);
	const { folder } = f.storage;
	const session = await built.openHubSession({ folder, nativeBinding, masterKey: key });
	try {
		const native = await sessionTransport(session, key, folder, built);
		try {
			const { peer } = await device(native, client);
			const router = built.createNativeApiRouter(session);
			const actual = routes.map((route) => router.dispatch(peer, "GET", route, undefined));
			expect(actual).toEqual(expected);
			ok(router.dispatch(peer, "PUT", SETTINGS_PATH, encode(OTHER)), OTHER);
			ok(router.dispatch(peer, "GET", SETTINGS_PATH, undefined), OTHER);
			refused(router.dispatch(client.peer, "GET", SETTINGS_PATH, undefined), 403, "FORBIDDEN");
		} finally {
			await closeSessionTransport(native);
		}
	} finally {
		await session.close();
	}
});

import { afterEach, beforeEach, expect, it } from "vitest";
import { createNativeApiRouter } from "../../../src/api/router.ts";
import { type HubSession, nativeGmailSignIn } from "../../../src/lifecycle/session.ts";
import { bootstrap, type NativeFixture, type TestDevice } from "../../authz/native-fixture.ts";
import {
	closeSessionTransport,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../../lifecycle/session-helpers.ts";
import { NEW_ACCOUNT } from "./sign-in-fixture.ts";

let fixture: SessionFixture;
let session: HubSession;
let native: NativeFixture;
let device: TestDevice;
beforeEach(async () => {
	fixture = sessionFixture("draftyak-gmail-sign-in-");
	const key = fixture.key();
	session = await fixture.open({ masterKey: key });
	native = await sessionTransport(session, key, fixture.folder);
	device = await bootstrap(native);
});
afterEach(async () => {
	await closeSessionTransport(native);
	await fixture.remove();
});

const flows = (): number | undefined =>
	session.store.read((sql) =>
		sql.get<{ n: number }>("SELECT count(*) AS n FROM main.gmail_connection_flows"),
	)?.n;

it("starts no flow while the Gmail plugin isn't switched on", () => {
	const router = createNativeApiRouter(session);
	const call = (method: string, path: string, body?: unknown) => {
		const { status, body: answer } = router.dispatch(
			device.peer,
			method,
			`/api/v1/accounts/gmail/flow/${path}`,
			body === undefined ? undefined : Buffer.from(JSON.stringify(body)),
		);
		return { status, value: JSON.parse(Buffer.from(answer).toString()) };
	};
	expect(call("GET", "current")).toEqual({ status: 404, value: { code: "NOT_FOUND" } });
	expect(call("POST", "start", NEW_ACCOUNT)).toEqual({
		status: 503,
		value: { code: "UNAVAILABLE" },
	});
	expect(call("POST", "start", {})).toEqual({ status: 400, value: { code: "INVALID_REQUEST" } });
	expect(flows()).toBe(0);
});

it("keeps one sign-in for the session and closes it with the session", async () => {
	const signIn = nativeGmailSignIn(session);
	expect(nativeGmailSignIn(session)).toBe(signIn);
	expect(signIn.current(device.peer)).toBeNull();
	expect(() => nativeGmailSignIn({ ...session })).toThrow("SESSION_UNAVAILABLE");
	await closeSessionTransport(native);
	await session.close();
	expect(() => nativeGmailSignIn(session)).toThrow("SESSION_UNAVAILABLE");
	expect(() => signIn.current(device.peer)).toThrow("UNAVAILABLE");
});

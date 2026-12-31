import {
	type Challenge,
	checkChallenge,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it, vi } from "vitest";
import {
	parseSiwcAuthorizationBytes,
	type SiwcAuthorization,
} from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import { type NativeDeviceContext, openNativeDeviceApi } from "../../hub/src/api/device/context.ts";
import { loadComposition } from "../../hub/src/kernel/compositions.ts";
import { loadHubComposition } from "../../hub/src/lifecycle/composition-load.ts";
import { type HubSession, nativeAiInstances } from "../../hub/src/lifecycle/session.ts";
import { bootstrap, idOf, PIN, type TestDevice } from "../../hub/test/authz/native-fixture.ts";
import {
	closeSessionTransport,
	nativeBinding,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../../hub/test/lifecycle/session-helpers.ts";
import { confirm, http, pair, reply } from "../../hub/test/m4-device-routes/standings.ts";
import { envelope } from "../../hub/test/m4-pending-admin/fixture.ts";
import type { SiwcSignInDeps } from "../src/signin.ts";
import { SIWC_RESPONSES_URL } from "../src/verifier.ts";
import { bundles, manifest, plan } from "./support/plan-bundle.ts";
import { browse, type Harness } from "./support/sign-in-harness.ts";
import {
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_PATHS,
	type SiwcAuthFront,
	startSiwcAuthFront,
} from "./support/siwc-auth-front.ts";

// The connected module in a running hub with a stored instance of the plan: a device asks, reviews
// and approves over the hub's own listener, and only the auth server and the owner's browser are
// stand-ins.

// The fixed callback port may be taken on the computer that runs this.
vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	const createSiwcSignIn = (deps: SiwcSignInDeps) =>
		actual.createSiwcSignIn({ ...deps, callbackPort: 0 });
	return { ...actual, createSiwcSignIn };
});

const NAME = "DYTEST plan";
const WAIT = { timeout: 15_000, interval: 50 };
let files: SessionFixture | undefined;
let front: SiwcAuthFront | undefined;
let hub: NativeDeviceContext | undefined;
afterEach(async () => {
	await hub?.close();
	await files?.remove();
	await front?.close();
});

/** Installs the plan's plugin and stores the owner's instance of it. */
async function planInstance(session: HubSession): Promise<string> {
	const plugins = await session.plugins();
	await plugins.stageBundled(plan.id, manifest.version, plan.archive, 0);
	const owner = session.devices.currentState().ownerUserId as string;
	const { records } = nativeAiInstances(session);
	const { id } = session.store.write((tx) =>
		records.create(tx, owner, {
			pluginId: plan.id,
			providerName: NAME,
			profile: "responses-plan-v1",
			endpoint: SIWC_RESPONSES_URL,
			format: null,
			model: "dytest-plan-model",
			settings: {},
			allowPlaintextLan: false,
		}),
	);
	return id;
}
interface Prepared {
	readonly app: TestDevice;
	readonly other: TestDevice;
	readonly instance: string;
}
/** The app that runs the hub, another confirmed desktop and the instance, before the hub starts. */
async function prepared(f: SessionFixture): Promise<Prepared> {
	const key = f.key();
	const session = await f.open({ masterKey: key, bundles, composition: await connected() });
	const native = await sessionTransport(session, key, f.folder);
	try {
		const app = await bootstrap(native);
		const other = await pair(session, native, app);
		await confirm(native, app, other, "desktop");
		return { app, other, instance: await planInstance(session) };
	} finally {
		await closeSessionTransport(native);
		await session.close();
	}
}
const connected = () => loadHubComposition(loadComposition);
const pathOf = (route: string, id = ""): string =>
	(DEVICE_API_ROUTES.find((entry) => entry.id === route)?.path ?? "").replace("<id>", id);

it("signs in and disconnects by the hub's own review, PIN and routes", async () => {
	const f = sessionFixture("draftyak-module-approval-");
	files = f;
	const auth = await startSiwcAuthFront();
	front = auth;
	const { app, other, instance } = await prepared(f);
	const composition = await connected();
	const running = await auth.net(() =>
		openNativeDeviceApi(
			{ folder: f.folder, nativeBinding, masterKey: f.key(), bundles, composition },
			Object.freeze({ testUpstreams: false, runtimeMode: "sidecar" }),
		),
	);
	hub = running;
	const { port, hid } = running.endpoint;

	const send = async (method: "GET" | "POST", path: string, body?: object, device = app) => {
		const text = body === undefined ? "" : canonicalize(body);
		const answer = await reply(port, device, http(port, method, path, [], text));
		return { status: Number(answer.status), body: answer.body };
	};
	const refused = (status: number, code: string) => ({ status, body: canonicalize({ code }) });
	async function answered<T>(route: string, sent: ReturnType<typeof send>): Promise<T> {
		const { status, body } = await sent;
		expect([status, body]).toEqual([200, expect.any(String)]);
		expect(checkRouteResponseBytes(route, Buffer.from(body))).toBe(true);
		return JSON.parse(body) as T;
	}
	async function reviewed(kind: string): Promise<OperationReview> {
		const asked = send("POST", pathOf("new-operation"), { kind, ids: [instance] });
		const { id } = await answered<{ id: string }>("new-operation", asked);
		return answered("operation-review", send("GET", pathOf("operation-review", id)));
	}
	/** The device signs a challenge for what it was shown, and sends it with the PIN. */
	async function approve(shown: OperationReview, pin = PIN) {
		const wanted = { kind: "admin.v1", id: shown.id } as const;
		const issued = await answered<Challenge>(
			"challenge",
			send("POST", pathOf("challenge"), wanted),
		);
		expect(checkChallenge(issued, shown, wanted, { hub: hid, device: idOf(app) })).toBe(true);
		return send("POST", pathOf("admin"), envelope(issued, app, pin));
	}
	const authorization = (id: string, device = app) =>
		send("GET", `/device/v1/ai/${id}/authorization`, undefined, device);
	const state = async (): Promise<unknown> => {
		const { status, body } = await send("GET", `/api/v1/ai/instances/${instance}/state`);
		expect(status).toBe(200);
		return JSON.parse(body);
	};

	// The module finds the instance once the hub has opened its plugins, which it does by itself.
	await vi.waitFor(async () => expect(await state()).toMatchObject({ signIn: "none" }), WAIT);
	const connect = await reviewed("ai.credential-connect");
	expect(connect.subject).toEqual({
		instance,
		name: NAME,
		flow: "hub",
		enablePlan: false,
		account: null,
	});
	expect(await approve(connect, "111111")).toEqual(refused(403, "PIN_INVALID"));
	expect(await authorization(connect.id)).toEqual(refused(404, "NOT_FOUND"));
	expect(auth.requests).toEqual([]);

	expect(await approve(connect)).toMatchObject({ status: 200 });
	const { authorizationUrl } = await vi.waitFor(async (): Promise<SiwcAuthorization> => {
		const { status, body } = await authorization(connect.id);
		expect([200, 503]).toContain(status);
		expect(status).toBe(200);
		return parseSiwcAuthorizationBytes(connect.id, Buffer.from(body));
	}, WAIT);
	expect(new URL(authorizationUrl).origin).toBe(SIWC_AUTH_ISSUER);
	expect(await authorization(connect.id, other)).toEqual(refused(404, "NOT_FOUND"));

	expect(await browse({ fake: auth.fake } as Harness, authorizationUrl)).toMatchObject({
		status: 200,
	});
	const { email: account } = SIWC_AUTH_ACCOUNT;
	const signedIn = { signIn: "signed-in", planUsage: "on", account, notice: null, path: "hub" };
	await vi.waitFor(async () => expect(await state()).toEqual(signedIn), WAIT);
	expect(await authorization(connect.id)).toEqual(refused(409, "STALE"));

	const disconnect = await reviewed("ai.credential-disconnect");
	expect(disconnect.subject).toEqual({ instance, name: NAME, account });
	expect(await approve(disconnect)).toMatchObject({ status: 200 });
	await vi.waitFor(async () => expect(await state()).toMatchObject({ signIn: "signed-out" }), WAIT);
	const revoked = auth.requests.filter(({ target }) => target === SIWC_AUTH_PATHS.revocation);
	expect(revoked).toHaveLength(1);

	await running.close();
	const session = await f.open({ bundles, composition: await connected() });
	const log = session.store.read((db) => {
		session.audit.verify(db);
		return session.audit.exportVerifiedJsonl(db).jsonl;
	});
	const events = log
		.split("\n")
		.filter((line) => line.includes("credential"))
		.map((line) => (JSON.parse(line) as { action: string }).action);
	expect(events).toEqual([
		"admin.ai.credential_connect.approved",
		"credential.created",
		"ai.credential.connected",
		"admin.ai.credential_connect.completed",
		"admin.ai.credential_disconnect.approved",
		"ai.credential.revocation_confirmed",
		"credential.disconnected",
		"admin.ai.credential_disconnect.completed",
	]);
	for (const secret of [account, authorizationUrl]) expect(log).not.toContain(secret);
}, 90_000);

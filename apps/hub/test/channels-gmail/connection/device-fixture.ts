import type { Challenge, OperationReview, SignedEnvelope } from "@draftyak/protocol/device-api";
import { expect, vi } from "vitest";
import type { GmailFlowStatus } from "../../../src/channels/gmail/connection/flow-values.ts";
import type { TimerClock } from "../../../src/kernel/clock.ts";
import type { HubSession } from "../../../src/lifecycle/session.ts";
import type { TestDevice } from "../../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import type { SessionFixture } from "../../lifecycle/session-helpers.ts";
import type { EventStream } from "../../m4-device-routes/running.ts";
import type { Bundle } from "../../plugins/installer-fixtures.ts";
import type { GoogleFixture } from "./google-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ GOOGLE_OAUTH_CLIENT_ID },
	{ canonicalize },
	{ GoogleSignInRequests },
	{ newId },
	{ systemClock },
	{ nativePluginInputs },
	{ recordInstance },
	{ bootstrap },
	{ closeSessionTransport, sessionFixture, sessionTransport },
	{ closeRunning, openStream, runHub },
	{ confirm, http, pair, reply },
	{ envelope },
	{ bundle },
	{ CLIENT_SECRET, createGoogleFixture, REDIRECT, SOCKET_WAIT },
] = await Promise.all([
	import("@draftyak/fakes"),
	import("@draftyak/protocol/jcs"),
	import("../../../src/channels/gmail/connection/google-requests.ts"),
	import("../../../src/kernel/ids.ts"),
	import("../../../src/kernel/clock.ts"),
	import("../../../src/lifecycle/native-session-context.ts"),
	import("../../../src/plugins/activation/instances.ts"),
	import("../../authz/native-fixture.ts"),
	import("../../lifecycle/session-helpers.ts"),
	import("../../m4-device-routes/running.ts"),
	import("../../m4-device-routes/standings.ts"),
	import("../../m4-pending-admin/fixture.ts"),
	import("../../plugins/installer-fixtures.ts"),
	import("./google-fixture.ts"),
]);

export const FLOW = "/api/v1/accounts/gmail/flow";
const STEP = "/device/v1/accounts/gmail/flow";
const GMAIL = "channel-gmail";
export const VERSIONS: readonly [Bundle, Bundle] = [
	bundle(GMAIL),
	bundle(GMAIL, { version: "1.0.1" }),
];
export const NEW_MAILBOX: Readonly<Record<string, unknown>> = Object.freeze({
	mode: "full",
	disclosureVersion: 2,
	historyLimitDays: 90,
});

export interface Answer {
	readonly status: string;
	readonly value: unknown;
}
export const refused = (status: number, code: string): Answer => ({
	status: String(status),
	value: { code },
});

export interface Kept {
	readonly accounts: readonly {
		readonly id: string;
		readonly alias: string;
		readonly mode: string;
		readonly status: string;
		readonly address: string;
	}[];
	readonly tokens: readonly {
		readonly owner: string;
		readonly generation: number;
		readonly status: string;
	}[];
	readonly bindings: number;
	readonly clients: number;
	readonly clientSecrets: number;
	readonly flow: string | undefined;
	readonly approvals: number;
}
/** What the database says about accounts, their credentials, the newest flow and used approvals. */
export function kept({ store }: Pick<HubSession, "store">): Kept {
	return store.read((sql) => {
		const count = (from: string): number =>
			sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${from}`)?.n ?? -1;
		return {
			accounts: sql.all(
				`SELECT id,json_extract(account_json,'$.alias') AS alias,
				 json_extract(account_json,'$.mode') AS mode,json_extract(account_json,'$.status') AS status,
				 json_extract(account_json,'$.address') AS address FROM main.accounts ORDER BY id`,
			),
			tokens: sql.all(
				`SELECT owner_id AS owner,generation,status FROM main.credentials
				 WHERE kind='gmail-oauth' ORDER BY owner_id`,
			),
			bindings: count("gmail_credentials"),
			clients: count("gmail_account_clients"),
			clientSecrets: count("credentials WHERE kind<>'gmail-oauth'"),
			flow: sql.get<{ state: string }>(
				`SELECT phase||coalesce(' '||reason,'')||' '||cleanup AS state
				 FROM main.gmail_connection_flows ORDER BY generation DESC LIMIT 1`,
			)?.state,
			approvals: count("pending_admin_operations WHERE consumed_at IS NOT NULL"),
		};
	});
}
export const NOTHING: Readonly<Omit<Kept, "flow">> = Object.freeze({
	accounts: [],
	tokens: [],
	bindings: 0,
	clients: 0,
	clientSecrets: 0,
	approvals: 0,
});

/** The real time, which a test can move on. */
export interface MovedClock extends TimerClock {
	skipped: number;
}

export interface DeviceFixture {
	readonly files: SessionFixture;
	readonly google: GoogleFixture;
	readonly clock: MovedClock;
	/** The owner's desktop, another one with every right, and a phone without the admin right. */
	readonly desktop: TestDevice;
	readonly second: TestDevice;
	readonly phone: TestDevice;
	port: number;
	session: HubSession;
	/** Closes the running hub and opens the product's own again, over this folder or a copy. */
	restart(folder?: string): Promise<void>;
	/**
	 * Selects the Gmail plugin and records the owner's approval of it through the plugin services'
	 * own functions: the approval of plugins has its own tests.
	 */
	switchOn(version?: Bundle): Promise<void>;
	switchOff(): Promise<void>;
	call(device: TestDevice, method: string, path: string, body?: unknown): Promise<Answer>;
	current(device?: TestDevice): Promise<GmailFlowStatus>;
	start(input?: Readonly<Record<string, unknown>>, device?: TestDevice): Promise<GmailFlowStatus>;
	/** Binds the client, lets the owner consent at Google and returns the flow once Google answered. */
	toReview(flow: GmailFlowStatus, clientId?: string): Promise<GmailFlowStatus>;
	signIn(input?: Readonly<Record<string, unknown>>): Promise<GmailFlowStatus>;
	open(accountId: string, device?: TestDevice): Promise<Answer>;
	/** The review the owner sees and the envelope that approves it. */
	sign(
		accountId: string,
		pin?: string,
	): Promise<{ readonly review: OperationReview; readonly signed: SignedEnvelope }>;
	approve(signed: SignedEnvelope, device?: TestDevice): Promise<Answer>;
	connect(input?: Readonly<Record<string, unknown>>): Promise<GmailFlowStatus>;
	cancel(flow: GmailFlowStatus): Promise<GmailFlowStatus>;
	events(): Promise<EventStream>;
	close(): Promise<void>;
}

/** The product's device listener over a prepared folder, with Google's fake behind the hub. */
export async function deviceFixture(): Promise<DeviceFixture> {
	const files = sessionFixture("draftyak-gmail-connect-");
	const google = await createGoogleFixture();
	const spies = (["exchange", "address", "revoke"] as const).map((name) => {
		const actual = GoogleSignInRequests.prototype[name] as (...input: unknown[]) => unknown;
		return vi.spyOn(GoogleSignInRequests.prototype, name).mockImplementation(function (
			this: unknown,
			...input: unknown[]
		) {
			return google.run(() => actual.apply(this, input)) as never;
		});
	});
	const clock: MovedClock = {
		skipped: 0,
		wallMs: () => Date.now() + clock.skipped,
		monotonicMs: () => performance.now() + clock.skipped,
		after: systemClock.after,
	};
	const bundles = VERSIONS.map(({ id, lock }) => ({ id, package: { ...lock } }));
	const close = async (): Promise<void> => {
		await closeRunning();
		for (const spy of spies) spy.mockRestore();
		await google.close();
		await files.remove();
	};
	try {
		const key = files.key();
		const prepared = await files.open({ masterKey: key });
		const native = await sessionTransport(prepared, key, files.folder);
		let devices: Pick<DeviceFixture, "desktop" | "second" | "phone">;
		try {
			const desktop = await bootstrap(native);
			const second = await pair(prepared, native, desktop);
			await confirm(native, desktop, second, "desktop");
			const phone = await pair(prepared, native, desktop);
			await confirm(native, desktop, phone, "mobile");
			devices = { desktop, second, phone };
		} finally {
			await closeSessionTransport(native);
			await prepared.close();
		}
		const run = (folder: string) => runHub({ folder, key: files.key }, { bundles, clock });
		const { desktop } = devices;
		const ok = async <T>(...asked: Parameters<DeviceFixture["call"]>): Promise<T> => {
			const { status, value } = await f.call(...asked);
			expect([status, value]).toEqual(["200", expect.anything()]);
			return value as T;
		};
		const plugins = async () => ({
			registry: await f.session.plugins(),
			database: nativePluginInputs(f.session).database,
		});
		const f: DeviceFixture = {
			files,
			google,
			clock,
			...devices,
			...(await run(files.folder)),
			async restart(folder = files.folder) {
				await closeRunning();
				Object.assign(f, await run(folder));
			},
			async switchOn(version = VERSIONS[0]) {
				const { registry, database } = await plugins();
				const candidate = await registry.reserveBundledCandidate(
					version.id,
					version.lock.version,
					version.archive,
					registry.get(version.id)?.generation ?? 0,
				);
				database.write((scope) => {
					const { pluginId, id, versionId, epoch, generation } = registry.selectCandidate(
						scope,
						candidate,
					);
					recordInstance(database.sql(scope), {
						pluginId,
						registryId: id,
						versionId,
						epoch,
						generation,
						artifactDigest: "a".repeat(64),
						surfaceDigest: "b".repeat(64),
						reviewDigest: "c".repeat(64),
						operationId: newId(),
						at: Date.now(),
					});
				});
			},
			async switchOff() {
				const { registry, database } = await plugins();
				const { generation } = registry.get(GMAIL) ?? expect.unreachable("no Gmail plugin");
				database.write((scope) => registry.disable(scope, GMAIL, generation));
			},
			async call(device, method, path, body) {
				const text = body === undefined ? "" : canonicalize(body);
				const answer = await reply(f.port, device, http(f.port, method, path, [], text));
				return { status: answer.status, value: JSON.parse(answer.body) };
			},
			current: (device = desktop) => ok(device, "GET", `${FLOW}/current`),
			start: (input = NEW_MAILBOX, device = desktop) => ok(device, "POST", `${FLOW}/start`, input),
			async toReview({ id: flowId }, clientId = GOOGLE_OAUTH_CLIENT_ID) {
				const client = { clientId, clientSecret: CLIENT_SECRET };
				await ok(desktop, "POST", `${STEP}/client`, { flowId, client, redirectUri: REDIRECT });
				const { authorizationUrl } = await ok<{ authorizationUrl: string }>(
					desktop,
					"POST",
					`${STEP}/authorize`,
					{ flowId },
				);
				const { searchParams } = await google.consent(authorizationUrl);
				await ok(desktop, "POST", `${STEP}/relay`, {
					flowId,
					state: searchParams.get("state"),
					code: searchParams.get("code"),
					redirectUri: REDIRECT,
				});
				return vi.waitFor(async () => {
					const flow = await f.current();
					expect(flow.phase).not.toBe("exchanging");
					return flow;
				}, SOCKET_WAIT);
			},
			signIn: async (input) => f.toReview(await f.start(input)),
			open: (accountId, device = desktop) =>
				f.call(device, "POST", "/device/v1/operations", {
					kind: "account.connect",
					ids: [accountId],
				}),
			async sign(accountId, pin) {
				const opened = await f.open(accountId);
				expect(opened).toEqual({ status: "200", value: { id: expect.any(String) } });
				const { id } = opened.value as { id: string };
				const review = await ok<OperationReview>(desktop, "GET", `/device/v1/operations/${id}`);
				const asked = { kind: "admin.v1", id };
				const challenge = await ok<Challenge>(desktop, "POST", "/device/v1/challenges", asked);
				return { review, signed: envelope(challenge, desktop, pin) };
			},
			approve: (signed, device = desktop) => f.call(device, "POST", "/device/v1/admin", signed),
			async connect(input) {
				const { accountId } = await f.signIn(input);
				const { review, signed } = await f.sign(accountId);
				expect(await f.approve(signed)).toEqual({
					status: "200",
					value: { kind: "admin.v1", id: review.id },
				});
				return f.current();
			},
			cancel: ({ id: flowId }) => ok(desktop, "POST", `${FLOW}/cancel`, { flowId }),
			events: () => openStream(f.port, desktop),
			close,
		};
		return f;
	} catch (error) {
		await close();
		throw error;
	}
}

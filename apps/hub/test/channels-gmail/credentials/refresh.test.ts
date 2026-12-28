import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { ClientRequest } from "node:http";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import {
	createGoogleOAuthFake,
	GOOGLE_OAUTH_CLIENT_ID,
	GOOGLE_OAUTH_REDIRECT_URI,
} from "@draftyak/fakes";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../../src/audit/chain.ts";
import {
	GMAIL_CREDENTIAL_MIGRATIONS,
	GmailCredentials,
} from "../../../src/channels/gmail/connection/google-credentials.ts";
import { CredentialRefreshError, CredentialVault } from "../../../src/credentials/vault.ts";
import { EVENT_MIGRATIONS, EventLog } from "../../../src/events/log.ts";
import { WorkDatabase } from "../../../src/jobs/database.ts";
import { JOB_MIGRATIONS } from "../../../src/jobs/queue.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import {
	type NetworkTestHooks,
	withNetworkTestHooks,
} from "../../../src/plugins/broker/network/test-context.ts";
import { HubStore } from "../../../src/store/store.ts";
import { fakeClock } from "../../credentials/helpers.ts";
import { createTlsFixture } from "../../plugins/broker/tls-fixture.ts";
import { migrations, nativeBinding } from "../../store/helpers.ts";

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
beforeAll(async () => {
	tls = await createTlsFixture(["oauth2.googleapis.com"]);
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const OWNER = newId(),
	ACCOUNT = newId();
const BINDING = { ownerKind: "account" as const, ownerId: ACCOUNT, kind: "gmail-oauth" as const };
const SECRET = "DYTEST-client-secret";
const policy = { deniedAddresses: [], deniedPorts: [] };
const SECOND = 1_000,
	MINUTE = 60 * SECOND;
type Mode = "normal" | "lost" | "hang" | "cut" | "stall" | "oversize" | "malformed";
type Tokens = { access_token: string; refresh_token: string; expires_in: number };
const defer = () => {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((yes) => {
		resolve = yes;
	});
	return { promise, resolve };
};
async function closedLoopbackPort(): Promise<number> {
	const reservation = createTcpServer();
	try {
		await new Promise<void>((resolve, reject) => {
			reservation.once("error", reject);
			reservation.listen(0, "127.0.0.1", resolve);
		});
		const address = reservation.address();
		if (!address || typeof address === "string") throw new Error("Fixture address unavailable");
		return address.port;
	} finally {
		if (reservation.listening)
			await new Promise<void>((resolve, reject) =>
				reservation.close((error) => (error ? reject(error) : resolve())),
			);
	}
}
/** Google keeps a refresh token as it is unless the fixture has it changed with each exchange. */
async function fixture(rotate = false, lifeMs = 0) {
	const time = fakeClock(Date.now());
	const fake = createGoogleOAuthFake({
		rotateRefreshTokens: rotate,
		clients: [
			{
				clientId: GOOGLE_OAUTH_CLIENT_ID,
				clientSecret: SECRET,
				redirectUris: [GOOGLE_OAUTH_REDIRECT_URI],
			},
		],
	});
	const verifier = "DYTEST-verifier".padEnd(43, "x");
	const auth = await fake.fetch(
		`/o/oauth2/v2/auth?${new URLSearchParams({ response_type: "code", client_id: GOOGLE_OAUTH_CLIENT_ID, redirect_uri: GOOGLE_OAUTH_REDIRECT_URI, state: "DYTEST-state", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), scope: "openid email https://www.googleapis.com/auth/gmail.modify", access_type: "offline", prompt: "consent" })}`,
		{ redirect: "manual" },
	);
	const code = new URL(auth.headers.get("location") as string).searchParams.get("code") as string;
	const exchange = await fake.fetch("/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: GOOGLE_OAUTH_CLIENT_ID,
			client_secret: SECRET,
			code,
			code_verifier: verifier,
			redirect_uri: GOOGLE_OAUTH_REDIRECT_URI,
		}),
	});
	const original = (await exchange.json()) as Tokens;
	expect(exchange.status).toBe(200);
	let requests = 0,
		mode: Mode = "normal",
		network: NetworkTestHooks = {},
		timeoutMs = 5000;
	let reply: { status: number; body: string; headers: Record<string, string> } | undefined,
		clientFailure: Error | undefined;
	let entered = defer(),
		release: ReturnType<typeof defer> | undefined;
	const server = createServer({ cert: tls.cert, key: tls.key }, async (req, res) => {
		requests++;
		entered.resolve();
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		if (release) await release.promise;
		if (mode === "hang") return;
		if (reply) {
			res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
			res.end(reply.body);
			return;
		}
		const body = Buffer.concat(chunks);
		const response = await fake.fetch("/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body,
		});
		if (mode === "lost") {
			res.destroy();
			return;
		}
		const responseBody = Buffer.from(await response.arrayBuffer());
		if (mode === "cut" || mode === "stall") {
			res.writeHead(200, {
				"content-type": "application/json",
				"content-length": responseBody.length,
			});
			res.write(responseBody.subarray(0, 40), () => {
				if (mode === "cut") res.destroy();
			});
			return;
		}
		res.writeHead(response.status, { "content-type": "application/json" });
		res.end(
			mode === "oversize"
				? JSON.stringify({ ...JSON.parse(responseBody.toString()), padding: "x".repeat(24_577) })
				: mode === "malformed"
					? "{}"
					: responseBody,
		);
	});
	await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Fixture address unavailable");
	let targetPort = address.port;
	const parent = realpathSync.native(os.tmpdir()),
		dir = realpathSync.native(mkdtempSync(path.join(parent, "draftyak-gmail-credentials-")));
	const filename = path.join(dir, "fixture.db"),
		key = new MasterKey(randomBytes(32));
	const auditBytes = key.derive("audit"),
		audit = new AuditChain(auditBytes);
	auditBytes.fill(0);
	const fault = path.join(dir, "fault");
	mkdirSync(fault);
	const registered = {
		audit: path.join(migrations, "audit"),
		jobs: JOB_MIGRATIONS,
		events: EVENT_MIGRATIONS,
		credentials: path.resolve(import.meta.dirname, "../../../src/credentials/migrations"),
		accounts: path.resolve(import.meta.dirname, "../../../src/accounts/migrations"),
		gmailcredentials: GMAIL_CREDENTIAL_MIGRATIONS,
	};
	const options = { filename, nativeBinding, masterKey: key, migrations: { ...registered, fault } };
	let store = new HubStore({ ...options, create: true });
	const stores = [store],
		vaults: CredentialVault[] = [];
	cleanups.push(async () => {
		release?.resolve();
		for (const current of vaults) current.destroy();
		server.closeAllConnections();
		await new Promise<void>((yes) => server.close(() => yes()));
		for (const db of stores) db.close();
		audit.destroy();
		key.destroy();
		if (
			path.dirname(dir) !== parent ||
			!path.basename(dir).startsWith("draftyak-gmail-credentials-") ||
			realpathSync.native(dir) !== dir
		)
			throw new Error("Fixture cleanup refused");
		rmSync(dir, { recursive: true });
		expect(existsSync(dir)).toBe(false);
	});
	for (const namespace of Object.keys(registered)) await store.migrate(namespace);
	let database = new WorkDatabase(store),
		events = new EventLog(database, time.clock.wallMs),
		vault = new CredentialVault(store, audit, key, time.clock);
	const makeAdapter = () =>
		new GmailCredentials({
			store,
			database,
			events,
			audit,
			withOutbox: () => {
				throw new Error("DYTEST no outbox");
			},
			vault,
			clientFor: () => {
				if (clientFailure) throw clientFailure;
				return { clientId: GOOGLE_OAUTH_CLIENT_ID, clientSecret: SECRET };
			},
			egressPolicy: policy,
			now: time.clock.wallMs,
			timeoutMs,
		});
	let adapter = makeAdapter();
	vaults.push(vault);
	const reference = database.write((scope) =>
		adapter.createInTransaction(scope, ACCOUNT, OWNER, {
			kind: "gmail-oauth",
			accessToken: original.access_token,
			refreshToken: original.refresh_token,
			expiresAt: time.state.wall + lifeMs,
		}),
	);
	const run = <T>(work: () => T): T =>
		withNetworkTestHooks(
			{
				ca: tls.ca,
				resolve: async (host) => {
					expect(host).toBe("oauth2.googleapis.com");
					return [{ address: "93.184.216.34", family: 4 }];
				},
				dial: () => ({ address: "127.0.0.1", family: 4, port: targetPort }),
				...network,
			},
			work,
		);
	const use = (
		requestClass: "read" | "send" = "read",
		options: { readonly signal?: AbortSignal; readonly refreshAheadMs?: number } = {},
	) =>
		run(() =>
			vault.withCredential(
				reference,
				BINDING,
				{ requestClass, refresh: adapter.refresh, ...options },
				(value) => (value.kind === "gmail-oauth" ? value.accessToken : ""),
			),
		);
	return {
		...time,
		fake,
		original,
		get store() {
			return store;
		},
		get database() {
			return database;
		},
		get events() {
			return events;
		},
		get vault() {
			return vault;
		},
		get adapter() {
			return adapter;
		},
		reference,
		run,
		use,
		/** A read that renews the token five minutes before it ends. */
		early: () => use("read", { refreshAheadMs: 5 * MINUTE }),
		network: (hooks: NetworkTestHooks) => {
			network = hooks;
		},
		/** Google doesn't answer, or not to the end, and the adapter gives up before long. */
		silence: (next: "hang" | "stall") => {
			mode = next;
			timeoutMs = 1500;
			adapter = makeAdapter();
		},
		/** Nothing is wrong any more. */
		repair: () => {
			network = {};
			mode = "normal";
			reply = undefined;
			clientFailure = undefined;
			targetPort = address.port;
			timeoutMs = 5000;
			adapter = makeAdapter();
		},
		/** What a failure may not change: the tokens, the dates and what the app was told. */
		kept: () =>
			store.read((db) => [
				db.all("SELECT * FROM main.credentials"),
				db.all("SELECT * FROM main.gmail_credentials"),
				db.all("SELECT * FROM main.audit_events"),
				db.all("SELECT * FROM main.events"),
			]),
		filename,
		fault,
		requests: () => requests,
		targetPort: (port: number) => {
			targetPort = port;
		},
		mode: (next: Mode) => {
			mode = next;
		},
		reply: (status: number, body: unknown, headers: Record<string, string> = {}) => {
			reply = { status, body: typeof body === "string" ? body : JSON.stringify(body), headers };
		},
		clientFailure: (error: Error) => {
			clientFailure = error;
		},
		row: () =>
			store.read((db) =>
				db.get<{ generation: number; status: string; cleared: number }>(
					"SELECT generation,status,value IS NULL AS cleared FROM main.credentials WHERE id=?",
					[reference],
				),
			),
		replace: (accessToken = "DYTEST-reconnected") =>
			database.write((scope) =>
				adapter.replaceInTransaction(scope, ACCOUNT, {
					kind: "gmail-oauth",
					accessToken,
					refreshToken: "DYTEST-reconnected-refresh",
					expiresAt: time.state.wall + MINUTE,
				}),
			),
		hold: () => {
			entered = defer();
			release = defer();
			return { entered: entered.promise, release: release.resolve };
		},
		reopen: () => {
			vault.destroy();
			store.close();
			store = new HubStore(options);
			stores.push(store);
			database = new WorkDatabase(store);
			events = new EventLog(database, time.clock.wallMs);
			vault = new CredentialVault(store, audit, key, time.clock);
			vaults.push(vault);
			adapter = makeAdapter();
			return vault;
		},
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const token = (body: object = {}) => ({
	access_token: "DYTEST-next",
	token_type: "Bearer",
	expires_in: 3599,
	...body,
});
/** What can go wrong with an exchange, and how many of its requests reach Google. */
type Fault = [string, number, (f: Fixture) => unknown];
const faults: readonly Fault[] = [
	[
		"DNS doesn't answer",
		0,
		(f) => f.network({ resolve: () => Promise.reject(new Error("DYTEST-dns")) }),
	],
	[
		"DNS names a computer in the own network",
		0,
		(f) => f.network({ resolve: async () => [{ address: "192.168.1.1", family: 4 }] }),
	],
	["the connection is refused", 0, async (f) => f.targetPort(await closedLoopbackPort())],
	["the certificate is another one", 0, (f) => f.network({ ca: "" })],
	["the connection ends before the answer", 1, (f) => f.mode("lost")],
	["no answer comes in time", 1, (f) => f.silence("hang")],
	["the answer breaks off", 1, (f) => f.mode("cut")],
	["the answer stops in the middle", 1, (f) => f.silence("stall")],
	["the answer is too long", 1, (f) => f.mode("oversize")],
	["the answer has no token", 1, (f) => f.mode("malformed")],
	["the answer isn't JSON", 1, (f) => f.reply(200, "DYTEST")],
	["the answer is compressed", 1, (f) => f.reply(200, token(), { "content-encoding": "gzip" })],
	["the token ends at once", 1, (f) => f.reply(200, token({ expires_in: 0 }))],
	["the token is of another type", 1, (f) => f.reply(200, token({ token_type: "MAC" }))],
	["it leads elsewhere", 1, (f) => f.reply(302, "", { location: "https://other.example/token" })],
	[
		"a proxy answers with a page",
		1,
		(f) => f.reply(502, "<html>DYTEST</html>", { "content-type": "text/html" }),
	],
	...(
		[
			[500, "internal_failure"],
			[503, "server_error"],
			[429, "temporarily_unavailable"],
			[400, "temporarily_unavailable"],
			[400, "invalid_request"],
			[400, "unauthorized_client"],
			[401, "invalid_client"],
			[401, "invalid_grant"],
			[200, "invalid_grant"],
		] as const
	).map(
		([status, error]): Fault => [
			`Google answers ${status} ${error}`,
			1,
			(f) => f.reply(status, { error }),
		],
	),
	["a refusal brings a token", 1, (f) => f.reply(400, { ...token(), error: "invalid_grant" })],
	[
		"the hub can't tell its Google app",
		0,
		(f) => f.clientFailure(new CredentialRefreshError("invalid_grant")),
	],
];

describe("native Gmail credential refresh", () => {
	it.each(faults)("costs the mailbox nothing when %s", async (_, reaching, fail) => {
		const f = await fixture(false, 4 * MINUTE),
			before = f.kept();
		await fail(f);
		// The token lasts four more minutes.
		expect(await Promise.all([f.early(), f.early(), f.early()])).toEqual(
			Array.from({ length: 3 }, () => f.original.access_token),
		);
		expect(f.requests()).toBe(reaching);
		f.advance(4 * MINUTE);
		await expect(f.early()).rejects.toThrow("Credential unavailable");
		expect(f.requests()).toBe(2 * reaching);
		expect(f.kept()).toEqual(before);
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
		f.repair();
		await expect(f.early()).rejects.toThrow("Credential unavailable");
		f.advance(10 * SECOND);
		const next = await f.early();
		expect(f.fake.accessGrant(next)).toBeDefined();
		expect(f.requests()).toBe(2 * reaching + 1);
		expect(f.row()).toMatchObject({ status: "active", generation: 2 });
	});
	it.each([
		[429, "120", '{"error":"temporarily_unavailable"}', "application/json", 120 * SECOND],
		[503, "90", "<html>DYTEST</html>", "text/html", 90 * SECOND],
		[503, "1", '{"error":"server_error"}', "application/json", 5 * SECOND],
		[503, "999999999999999999999", '{"error":"server_error"}', "application/json", 5 * SECOND],
	])("leaves Google alone after a %i for as long as it asks (%s)", async (...answer) => {
		const [status, asked, body, type, wait] = answer,
			f = await fixture();
		f.reply(status, body, { "retry-after": asked, "content-type": type });
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		f.repair();
		f.advance(wait - 1);
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		expect(f.requests()).toBe(1);
		f.advance(1);
		expect(f.fake.accessGrant(await f.use())).toBeDefined();
	});
	it.each([1, 3599, 31_536_000, 1e15])(
		"believes no token that lives longer than an hour (%i s)",
		async (seconds) => {
			const f = await fixture(),
				lives = Math.min(seconds * SECOND, 60 * MINUTE);
			f.reply(200, token({ expires_in: seconds }));
			await expect(f.use()).resolves.toBe("DYTEST-next");
			f.repair();
			f.advance(lives - 1);
			await expect(f.use()).resolves.toBe("DYTEST-next");
			expect(f.requests()).toBe(1);
			f.advance(1);
			await expect(f.use()).resolves.not.toBe("DYTEST-next");
			expect(f.requests()).toBe(2);
		},
	);
	it.each([
		["alone", {}],
		["with a description", { error_description: "Token has been expired or revoked." }],
		["with members of its own", { error_subtype: "invalid_rapt", error_uri: "https://x.example" }],
	])("ends the sign-in when Google says invalid_grant (%s)", async (_, more) => {
		const f = await fixture();
		f.reply(400, { error: "invalid_grant", ...more });
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		expect(f.adapter.deadline(ACCOUNT)?.invalidAt).toBe(f.state.wall);
		expect(f.row()).toMatchObject({ status: "revoked", cleared: 1, generation: 2 });
	});
	it.each([true, false])(
		"serializes refresh and persists rotation=%s before another use",
		async (rotate) => {
			const f = await fixture(rotate);
			const results = await Promise.all([f.use(), f.use(), f.use()]);
			expect(f.requests()).toBe(1);
			expect(new Set(results).size).toBe(1);
			expect(results[0]).not.toBe(f.original.access_token);
			const reopened = f.reopen();
			await reopened.withCredential(f.reference, BINDING, { requestClass: "read" }, (value) => {
				expect(value.kind).toBe("gmail-oauth");
				if (value.kind === "gmail-oauth")
					expect(value.refreshToken === f.original.refresh_token).toBe(!rotate);
			});
		},
	);
	it("never refreshes send-class requests", async () => {
		const f = await fixture();
		await expect(f.use("send")).rejects.toThrow("Credential unavailable");
		expect(f.requests()).toBe(0);
	});
	it("hands no request to a connection that is refused", async () => {
		const f = await fixture();
		f.targetPort(await closedLoopbackPort());
		const end = vi.spyOn(ClientRequest.prototype, "end"),
			emit = vi.spyOn(ClientRequest.prototype, "emit");
		try {
			await expect(f.use()).rejects.toThrow("Credential unavailable");
			const codes = emit.mock.calls.flatMap(([event, error]) =>
				event === "error" && error instanceof Error
					? [Object.getOwnPropertyDescriptor(error, "code")?.value]
					: [],
			);
			expect(codes).toEqual(["ECONNREFUSED"]);
			expect(end.mock.calls.length).toBe(0);
		} finally {
			end.mockRestore();
			emit.mockRestore();
		}
	});
	it.each(["revoke", "disconnect", "delete"] as const)(
		"cannot restore credentials after racing %s",
		async (reason) => {
			const f = await fixture();
			const held = f.hold(),
				pending = f.use();
			const observed = expect(pending).rejects.toThrow("Credential unavailable");
			await held.entered;
			f.store.write((tx) => f.vault.invalidateInTransaction(tx, f.reference, BINDING, reason));
			held.release();
			await observed;
			expect(f.adapter.deadline(ACCOUNT)).toBeNull();
			expect(f.row()).toMatchObject({
				status:
					reason === "revoke" ? "revoked" : reason === "disconnect" ? "disconnected" : "deleted",
				cleared: 1,
			});
			f.reopen();
			await expect(f.use()).rejects.toThrow("Credential unavailable");
		},
	);
	it("cancels one caller's wait while the independent exchange may finish without revocation", async () => {
		const f = await fixture(),
			controller = new AbortController();
		const held = f.hold(),
			pending = f.use("read", { signal: controller.signal });
		const observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		controller.abort();
		held.release();
		await observed;
		await expect(f.use()).resolves.not.toBe(f.original.access_token);
		expect(f.requests()).toBe(1);
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
	});
	it("exchanges again at once after the hub stopped in the middle of an exchange", async () => {
		const f = await fixture(),
			held = f.hold(),
			before = f.kept(),
			pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		f.vault.destroy();
		await observed;
		held.release();
		f.reopen();
		expect(f.kept()).toEqual(before);
		expect(f.fake.accessGrant(await f.use())).toBeDefined();
		expect(f.requests()).toBe(2);
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
	});
	it("starts an ID-only deadline only for hub-observed invalid_grant and clears it atomically on reconnect", async () => {
		const f = await fixture();
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		const deadline = f.adapter.deadline(ACCOUNT);
		expect(deadline).toEqual({
			invalidAt: f.state.wall,
			deleteAt: f.state.wall + 30 * 24 * 60 * MINUTE,
		});
		expect(f.row()).toMatchObject({ status: "revoked", cleared: 1 });
		const revoked = f.row();
		f.reopen();
		expect(f.row()).toEqual(revoked);
		expect(f.adapter.deadline(ACCOUNT)).toEqual(deadline);
		expect(() => f.vault.describe(f.reference, BINDING)).toThrow("Credential unavailable");
		const committed = f.database.write((scope) =>
			f.events.page(scope, { userId: OWNER, afterSeq: 0 }),
		);
		expect(committed.events).toHaveLength(2);
		expect(
			committed.events.every(
				(event) =>
					event.kind === "accounts.changed" &&
					event.accountId === ACCOUNT &&
					event.ids.length === 1 &&
					event.ids[0] === ACCOUNT,
			),
		).toBe(true);
		f.database.write((scope) =>
			f.adapter.replaceInTransaction(scope, ACCOUNT, {
				kind: "gmail-oauth",
				accessToken: "DYTEST-reconnected",
				refreshToken: "DYTEST-reconnected-refresh",
				expiresAt: f.state.wall + MINUTE,
			}),
		);
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
		expect(await f.use()).toBe("DYTEST-reconnected");
		const events = f.database.write((scope) =>
			f.events.page(scope, { userId: OWNER, afterSeq: 0 }),
		);
		expect(events.events).toHaveLength(3);
		expect(
			events.events.every((event) => event.kind === "accounts.changed" && event.ids[0] === ACCOUNT),
		).toBe(true);
	});
	it("rejects partial persisted deadlines", async () => {
		const f = await fixture();
		for (const sql of [
			"UPDATE main.gmail_credentials SET invalid_at=1",
			"UPDATE main.gmail_credentials SET delete_at=1",
		])
			expect(() => f.store.write((tx) => tx.run(sql))).toThrow();
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
	});
	it("rolls back a duplicate binding even when the native caller catches its failure", async () => {
		const f = await fixture();
		expect(() =>
			f.database.write((scope) => {
				try {
					f.adapter.createInTransaction(scope, ACCOUNT, OWNER, {
						kind: "gmail-oauth",
						accessToken: "DYTEST-duplicate",
						refreshToken: "DYTEST-duplicate-refresh",
						expiresAt: f.state.wall + MINUTE,
					});
				} catch {
					/* A partial module operation must still abort the enclosing scope. */
				}
			}),
		).toThrow();
		expect(
			f.store.read((db) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM main.credentials"))?.n,
		).toBe(1);
	});
	it("cannot start a late invalid_grant deadline after authorized reconnect", async () => {
		const f = await fixture();
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		const held = f.hold(),
			pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		f.database.write((scope) =>
			f.adapter.replaceInTransaction(scope, ACCOUNT, {
				kind: "gmail-oauth",
				accessToken: "DYTEST-fresh",
				refreshToken: "DYTEST-fresh-refresh",
				expiresAt: f.state.wall + MINUTE,
			}),
		);
		held.release();
		await observed;
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
		expect(await f.use()).toBe("DYTEST-fresh");
	});
	it("cannot install a late successful exchange over an authorized replacement", async () => {
		const f = await fixture(),
			held = f.hold(),
			pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		f.replace("DYTEST-replacement");
		const current = f.vault.describe(f.reference, BINDING).generation;
		held.release();
		await observed;
		await expect(f.use()).resolves.toBe("DYTEST-replacement");
		expect(f.vault.describe(f.reference, BINDING).generation).toBe(current);
		f.reopen();
		await expect(f.use()).resolves.toBe("DYTEST-replacement");
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
		expect(f.requests()).toBe(1);
	});
	it("cascades a native purge to its Gmail binding without installing the late response", async () => {
		const f = await fixture(),
			held = f.hold(),
			pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		expect(
			f.store.read((db) =>
				db.get("SELECT credential_ref FROM main.gmail_credentials WHERE account_id=?", [ACCOUNT]),
			),
		).toBeDefined();
		f.store.write((tx) => f.vault.purgeInTransaction(tx, f.reference, BINDING));
		held.release();
		await observed;
		f.reopen();
		expect(f.row()).toBeUndefined();
		expect(
			f.store.read((db) =>
				db.get("SELECT credential_ref FROM main.gmail_credentials WHERE account_id=?", [ACCOUNT]),
			),
		).toBeUndefined();
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		expect(() => f.adapter.deadline(ACCOUNT)).toThrow("Credential unavailable");
		expect(f.requests()).toBe(1);
	});
	it("does not classify invalid_grant when its deadline and notification commit fails", async () => {
		const f = await fixture(),
			held = f.hold();
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		const pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		writeFileSync(
			path.join(f.fault, "0001_failure.sql"),
			`
		CREATE TABLE gmail_fault_parent(id INTEGER PRIMARY KEY) STRICT;
		CREATE TABLE gmail_fault_child(id INTEGER REFERENCES gmail_fault_parent(id) DEFERRABLE INITIALLY DEFERRED) STRICT;
		CREATE TRIGGER gmail_deadline_failure AFTER UPDATE OF invalid_at ON gmail_credentials WHEN NEW.invalid_at IS NOT NULL
		BEGIN INSERT INTO gmail_fault_child(id) VALUES(1); END;
		`,
		);
		await f.store.migrate("fault");
		held.release();
		await observed;
		expect(f.row()).toMatchObject({ status: "active", generation: 1 });
		expect(f.adapter.deadline(ACCOUNT)).toBeNull();
		const events = f.database.write((scope) =>
			f.events.page(scope, { userId: OWNER, afterSeq: 0 }),
		);
		// Only the creation is there. The refusal is heard again at the next exchange.
		expect(events.events).toHaveLength(1);
		f.store.write((tx) => tx.run("INSERT INTO main.gmail_fault_parent(id) VALUES(1)"));
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		f.advance(5 * SECOND);
		await expect(f.use()).rejects.toThrow("Credential unavailable");
		expect(f.adapter.deadline(ACCOUNT)?.invalidAt).toBe(f.state.wall);
		expect(f.row()).toMatchObject({ status: "revoked", generation: 2 });
	});
	it("never exposes a successful refresh after its persistence write fails", async () => {
		const f = await fixture(),
			held = f.hold();
		const pending = f.use(),
			observed = expect(pending).rejects.toThrow("Credential unavailable");
		await held.entered;
		writeFileSync(
			path.join(f.fault, "0001_failure.sql"),
			`
		CREATE TABLE gmail_fault_parent(id INTEGER PRIMARY KEY) STRICT;
		CREATE TABLE gmail_fault_child(id INTEGER REFERENCES gmail_fault_parent(id) DEFERRABLE INITIALLY DEFERRED) STRICT;
		CREATE TRIGGER gmail_refresh_failure AFTER UPDATE ON credentials WHEN NEW.generation=2
		BEGIN INSERT INTO gmail_fault_child(id) VALUES(1); END;
		`,
		);
		await f.store.migrate("fault");
		held.release();
		await observed;
		expect(f.row()).toMatchObject({ status: "active", generation: 1 });
		f.reopen();
		await expect(f.use("send")).rejects.toThrow("Credential unavailable");
		f.store.write((tx) => tx.run("INSERT INTO main.gmail_fault_parent(id) VALUES(1)"));
		expect(f.fake.accessGrant(await f.use())).toBeDefined();
		expect(f.row()).toMatchObject({ status: "active", generation: 2 });
	});
	it("redacts adapter JSON, audit, events and encrypted database files", async () => {
		const f = await fixture();
		await f.use();
		const audit = JSON.stringify(f.store.read((db) => db.all("SELECT * FROM audit_events")));
		const events = JSON.stringify(
			f.database.write((scope) => f.events.page(scope, { userId: OWNER, afterSeq: 0 })),
		);
		for (const secret of [SECRET, f.original.access_token, f.original.refresh_token]) {
			expect(JSON.stringify(f.adapter) + audit + events).not.toContain(secret);
			for (const suffix of ["", "-wal", "-shm"])
				if (existsSync(f.filename + suffix))
					expect(readFileSync(f.filename + suffix).includes(Buffer.from(secret))).toBe(false);
		}
	});
});

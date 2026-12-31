import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { GMAIL_PLUGIN_MANIFEST } from "@draftyak/channel-gmail/manifest";
import { createGmailFake, GMAIL_MODIFY_SCOPE, type GmailFake } from "@draftyak/fakes";
import type { SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildGmailArtifact } from "../../../../plugins/channel-gmail/scripts/artifact.ts";
import { preparePinnedPackage } from "../../src/artifacts/index.ts";
import { createGmailPluginChannel } from "../../src/channels/gmail/plugin-channel.ts";
import type { GmailChannelReply } from "../../src/channels/gmail/sync-binding.ts";
import { createGmailSyncService } from "../../src/channels/gmail/sync-service.ts";
import {
	CredentialRefreshError,
	type CredentialValue,
	CredentialVault,
} from "../../src/credentials/vault.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import {
	type ChannelProcess,
	createChannelProcesses,
} from "../../src/plugins/activation/channel-processes.ts";
import type { JsonMemberWriter } from "../../src/plugins/broker/blob/projection.ts";
import { createPluginHostHandler } from "../../src/plugins/broker/host.ts";
import { createChannelHostFetch } from "../../src/plugins/broker/host-fetch.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { createProductionProviderBroker } from "../../src/plugins/broker/provider-production.ts";
import { validateDiscovery } from "../../src/plugins/discovery/surface.ts";
import {
	createPluginSupervisor,
	type SupervisorEvent,
} from "../../src/plugins/supervisor/index.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import { epoch, makeRoots, until, writeBundle } from "../plugins/supervisor-helpers.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import { bodyStores, DAY_MS, mailbox, NOW } from "./sync-fixture.ts";

const TOKEN = "DYTEST-token";
const INITIAL: SyncRequest = { mode: "initial", since: NOW - 30 * DAY_MS };
const networkPolicy = { deniedAddresses: [], deniedPorts: [] };
const opened: NativeApplyFixture[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

/** Every process this file has started, and how many of the earlier ones still ran at that time. */
const children: { readonly child: ChildProcess; readonly beside: number }[] = [];
const isRunning = ({ exitCode, signalCode }: ChildProcess): boolean =>
	exitCode === null && signalCode === null;
const plugins = (): readonly (typeof children)[number][] =>
	children.filter(({ child }) =>
		child.spawnargs?.some((argument) => argument.startsWith("--account-mode=")),
	);
function onChild(message: unknown): void {
	const { process: child } = message as { readonly process: ChildProcess };
	children.push({ child, beside: plugins().filter((other) => isRunning(other.child)).length });
}

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
let packaged: { readonly entry: string; readonly files: { path: string; content: Buffer }[] };
beforeAll(async () => {
	subscribe("child_process", onChild);
	tls = await createTlsFixture(["gmail.googleapis.com"]);
	const { archive, lock } = await buildGmailArtifact();
	const files = [...preparePinnedPackage(archive, lock).files];
	packaged = {
		entry: lock.entry,
		files: files.map(([name, bytes]) => ({ path: name, content: Buffer.from(bytes) })),
	};
});
afterAll(() => {
	unsubscribe("child_process", onChild);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const f of opened.splice(0)) await f.cleanup();
	children.length = 0;
});

interface Seen {
	readonly target: string;
	readonly token: string;
	closed: boolean;
}
/** What becomes of one request: `answer` sends the mailbox's own response. */
type Step = (response: ServerResponse, answer: () => Promise<void>) => void;
const hang: Step = () => {};
const pass: Step = (_response, answer) => void answer();
/** A raw message on a line that is too slow for it. */
const drip: Step = (response) => {
	response.writeHead(200, { "content-type": "application/json" });
	response.write('{"raw":"');
	const timer = setInterval(() => response.write("QUJD"), 500);
	response.once("close", () => clearInterval(timer));
};
const refuse =
	(status: number, reason: string, headers: Readonly<Record<string, string>> = {}): Step =>
	(response) => {
		response.writeHead(status, { "content-type": "application/json", ...headers });
		const error = { code: status, message: "DYTEST refused", errors: [{ reason }] };
		response.end(JSON.stringify({ error }));
	};

/** Google on this machine. Each access token opens a mailbox; any other one is refused. */
async function openGoogle() {
	const mailboxes = new Map<string, GmailFake>();
	const requests: Seen[] = [];
	const steps: Step[] = [];
	const sockets = new Set<Socket>();
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		const { url: target = "", headers } = request;
		const token = (headers.authorization ?? "").slice("Bearer ".length);
		const seen: Seen = { target, token, closed: false };
		requests.push(seen);
		response.once("close", () => {
			seen.closed = true;
		});
		const answer = async (): Promise<void> => {
			const found = await mailboxes
				.get(token)
				?.fetch(target, { headers: { authorization: `Bearer ${token}` } });
			if (found === undefined) return refuse(401, "authError")(response, answer);
			response.writeHead(found.status, Object.fromEntries(found.headers));
			response.end(Buffer.from(await found.arrayBuffer()));
		};
		const step = steps.shift();
		if (step === undefined) void answer();
		else step(response, answer);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		const stopped = new Promise((resolve) => server.close(resolve));
		for (const socket of sockets) socket.destroy();
		await stopped;
	});
	const { port } = server.address() as AddressInfo;
	const hooks = {
		ca: tls.ca,
		resolve: async () => [{ address: "8.8.8.8", family: 4 as const }],
		dial: () => ({ address: "127.0.0.1", family: 4 as const, port }),
	};
	return { mailboxes, requests, steps, hooks };
}

/** Google's price of what a call has asked for, counted on Google's side. */
function price(requests: readonly Seen[]): number {
	return requests.reduce((sum, { target }) => {
		const { pathname, searchParams } = new URL(target, "https://gmail.googleapis.com");
		const [, read = ""] = pathname.split("/users/me/");
		const fixed = { profile: 1, history: 2, messages: 5 }[read];
		return sum + (fixed ?? (searchParams.get("format") === "raw" ? 60 : 20));
	}, 0);
}

/** The hub's side as a desktop builds it: the real supervisor, host handler, broker and vault. */
async function setup() {
	const box = await mailbox(opened, { bodies: true });
	const { f, clock } = box;
	const { store, database, devices, accounts } = f;
	const { audit, key: masterKey } = f.native;
	const { ownerEpoch, pluginInstanceId } = f.ref();
	const google = await openGoogle();
	const roots = makeRoots();
	cleanups.push(() => roots.cleanup());
	const vault = new CredentialVault(store, audit, masterKey);
	const processes = createChannelProcesses({ database, devices, accounts });
	const onMisuse = vi.fn();
	const channelFetch = createChannelHostFetch({
		store,
		audit,
		vault,
		clock: systemClock,
		networkPolicy,
		tickets: new SendTicketLedger(store, audit, vault, masterKey),
		bindingFor: processes.bindingFor,
		admitRead: processes.admit,
		serves: processes.serves,
		blobWriter: (_binding, _maxBytes, context) => processes.openRaw(context),
		onMisuse,
	});
	const provider = createProductionProviderBroker({ vault, networkPolicy });
	cleanups.push(() => provider.close());
	const events: SupervisorEvent[] = [];
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: createPluginHostHandler({
			processFor: processes.processFor,
			channelFetch: (params, context) =>
				withNetworkTestHooks(google.hooks, () => channelFetch(params, context)),
			provider,
			providerCallFor: () => undefined,
			onChanged: processes.changed,
			clock: systemClock,
		}),
		onEvent: (event) => void events.push(event),
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});
	const activation = await supervisor.activate(
		{
			pluginId: "channel-gmail",
			generation: "1",
			bundle: writeBundle(path.join(roots.bundles, "gmail"), packaged.files, packaged.entry),
			manifest: GMAIL_PLUGIN_MANIFEST,
			acceptSurface: ({ discover, tools }) => validateDiscovery("channel", discover, tools).ok,
		},
		{ epoch: epoch(String(ownerEpoch)) },
	);
	// The owner's approval of this version, as the hub looks it up for every request.
	store.write((tx) => {
		const [registry, version, digest] = [newId(), newId(), "0".repeat(64)];
		tx.run("INSERT INTO plugin_versions VALUES(?,'channel-gmail','1.0.0','{}',1)", [version]);
		tx.run("INSERT INTO plugin_generations VALUES(?,'channel-gmail',?,?,?,1,'staged')", [
			registry,
			version,
			f.account.userId,
			ownerEpoch,
		]);
		tx.run("INSERT INTO plugin_instances VALUES(?,'channel-gmail',?,?,?,1,?,?,?,?,1)", [
			pluginInstanceId,
			registry,
			version,
			ownerEpoch,
			digest,
			digest,
			digest,
			newId(),
		]);
	});
	const entries = new Map<string, ChannelProcess>();
	const attach = (entry: ChannelProcess) => {
		const end = processes.add(entry);
		const { instanceId } = entry.process;
		entries.set(instanceId, entry);
		return () => {
			end();
			entries.delete(instanceId);
		};
	};
	const refresh = vi.fn(
		async (value: CredentialValue) =>
			({
				...value,
				accessToken: "DYTEST-renewed",
				expiresAt: Date.now() + 3_600_000,
			}) as CredentialValue,
	);
	const channel = createGmailPluginChannel({
		plugins: { start: async () => activation, attach },
		store,
		vault,
		refresh,
		onChanged: async () => {},
	});
	cleanups.push(async () => {
		await channel.close();
		expect(entries.size).toBe(0);
		expect(onMisuse).not.toHaveBeenCalled();
		const denied = "SELECT action FROM audit_events WHERE action LIKE 'broker.denied.%'";
		expect(store.read((sql) => sql.all(denied))).toEqual([]);
	});

	/** Signs an account in to a mailbox that has these messages, all of yesterday. */
	function signIn(account: MetadataAccountRef, token: string, ids: string[], expiresAt?: number) {
		const { accountId } = account;
		store.write((tx) => {
			const reference = vault.createInTransaction(
				tx,
				{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
				{
					kind: "gmail-oauth",
					accessToken: token,
					refreshToken: "DYTEST-refresh",
					expiresAt: expiresAt ?? Date.now() + 3_600_000,
				},
			);
			tx.run("INSERT INTO gmail_credentials(account_id,user_id,credential_ref) VALUES(?,?,?)", [
				accountId,
				f.account.userId,
				reference,
			]);
		});
		const mail = createGmailFake({
			clock: { now: () => clock.wallMs() },
			accessGrant: () => ({
				scopes: [GMAIL_MODIFY_SCOPE],
				expiresAt: Number.MAX_SAFE_INTEGER,
			}),
		});
		google.mailboxes.set(token, mail);
		const add = (id: string, raw: Uint8Array = rawMail(id), ageMs = DAY_MS): void =>
			mail.addMessage({ id, raw, internalDate: clock.wallMs() - ageMs });
		for (const id of ids) add(id);
		return { mail, add };
	}
	const call = (account: MetadataAccountRef, signal = new AbortController().signal) => ({
		account,
		jobId: newId(),
		signal,
	});
	const sync = (account: MetadataAccountRef, request = INITIAL, signal?: AbortSignal) =>
		channel.sync({ ...call(account, signal), request });
	/** Follows the pages of one pass to its end. */
	async function readAll(account: MetadataAccountRef, from: SyncRequest = INITIAL) {
		const ids: string[] = [];
		let units = 0;
		let request = from;
		for (let pages = 1; pages <= 10; pages++) {
			const reply = await sync(account, request);
			if (reply.kind !== "result") throw new Error(`DYTEST ${reply.error.code}`);
			units += reply.units ?? Number.NaN;
			const { changes, cursor, more } = reply.value as SyncPage;
			for (const change of changes) if ("providerId" in change) ids.push(change.providerId);
			if (!more) return { ids: ids.toSorted(), cursor, units, pages };
			request = { ...request, cursor };
		}
		throw new Error("DYTEST the pass did not end");
	}
	async function readBody(account: MetadataAccountRef, providerId: string, full = false) {
		const chunks: Buffer[] = [];
		const blob = { ref: newId() };
		const ends: string[] = [];
		const writer: JsonMemberWriter = {
			async write(bytes) {
				chunks.push(Buffer.from(bytes));
			},
			async commit() {
				if (full) throw new Error("DYTEST disk full");
				ends.push("commit");
				return blob;
			},
			async abort() {
				ends.push("abort");
			},
		};
		const openRaw = vi.fn(() => writer);
		const message = { kind: "email", providerId } as const;
		const reply = await channel.body({ ...call(account), message, openRaw });
		return { reply, blob, ends, openRaw, bytes: Buffer.concat(chunks) };
	}
	const crashes = () => events.filter(({ type }) => type === "crashed");
	return {
		box,
		f,
		clock,
		google,
		channel,
		entries,
		crashes,
		refresh,
		signIn,
		sync,
		readAll,
		readBody,
	};
}

const transient = (units = 0): GmailChannelReply => ({
	kind: "error",
	error: { code: "TRANSIENT" },
	units,
});

describe("the packaged plugin in its own process", () => {
	it("reads a mailbox to its end, then what changed, then a message byte for byte", async () => {
		const { f, google, signIn, readAll, readBody } = await setup();
		const account = f.ref();
		const { mail, add } = signIn(account, TOKEN, ["m1", "m2", "m3"]);
		add("old", rawMail("old"), 31 * DAY_MS);
		const first = await readAll(account);
		expect(first).toMatchObject({ ids: ["m1", "m2", "m3"], units: price(google.requests) });

		google.requests.length = 0;
		const late = Array.from({ length: 9 }, (_, index) => `late${index}`);
		for (const id of late) add(id);
		mail.deleteMessage("m2");
		const changed = await readAll(account, { mode: "delta", cursor: first.cursor });
		expect(changed).toMatchObject({ pages: 2, units: price(google.requests) });
		expect(changed.ids).toEqual([...late, "m2"].toSorted());

		google.requests.length = 0;
		const raw = Buffer.concat([rawMail("large"), randomBytes(300_000)]);
		add("large", raw);
		const { reply, blob, ends, openRaw, bytes } = await readBody(account, "large");
		expect(reply).toMatchObject({
			kind: "result",
			value: { message: { kind: "email.message", providerId: "large", raw: blob } },
			units: 80,
		});
		expect(price(google.requests)).toBe(80);
		expect(bytes.equals(raw)).toBe(true);
		expect(ends).toEqual(["commit"]);
		expect(openRaw).toHaveBeenCalledTimes(1);
		expect(new Set(google.requests.map(({ token }) => token))).toEqual(new Set([TOKEN]));
		expect(plugins()).toHaveLength(1);
	});

	it("renews an expired sign-in once", async () => {
		const { f, google, signIn, readAll, refresh } = await setup();
		const { mail } = signIn(f.ref(), TOKEN, ["m1", "m2"], Date.now() - 1_000);
		google.mailboxes.clear();
		google.mailboxes.set("DYTEST-renewed", mail);
		expect(await readAll(f.ref())).toMatchObject({ ids: ["m1", "m2"] });
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(new Set(google.requests.map(({ token }) => token))).toEqual(new Set(["DYTEST-renewed"]));
	});

	it("renews a token that Google refuses early, and gives up when it refuses the new one", async () => {
		const { f, google, signIn, sync, readAll, refresh } = await setup();
		const { mail } = signIn(f.ref(), TOKEN, ["m1"]);
		google.mailboxes.clear();
		google.mailboxes.set("DYTEST-renewed", mail);
		expect(await sync(f.ref())).toEqual(transient(1));
		expect(refresh).not.toHaveBeenCalled();
		expect(await readAll(f.ref())).toMatchObject({ ids: ["m1"] });
		expect(refresh).toHaveBeenCalledTimes(1);

		google.mailboxes.clear();
		expect(await sync(f.ref())).toEqual(transient(1));
		expect(await sync(f.ref())).toEqual({
			kind: "error",
			error: { code: "AUTH_EXPIRED" },
			units: 1,
		});
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(plugins()).toHaveLength(1);
	});

	it("tells a sign-in that ended from one that only can't be renewed now", async () => {
		const { f, google, signIn, sync, readBody, refresh } = await setup();
		signIn(f.ref(), TOKEN, ["m1"], Date.now() - 1_000);
		refresh.mockRejectedValueOnce(new CredentialRefreshError("invalid_grant"));
		expect(await sync(f.ref())).toEqual({
			kind: "error",
			error: { code: "AUTH_REVOKED" },
			units: 1,
		});

		for (const [alias, cause] of [
			["dytest-second", new CredentialRefreshError("temporary")],
			["dytest-third", new Error("DYTEST cut off")],
		] as const) {
			const added = f.email({
				alias: `${alias}-mailbox`,
				address: `${alias}@example.invalid`,
				pluginInstanceId: f.account.pluginInstanceId,
			});
			f.database.write((scope) => f.accounts.create(scope, added));
			const waiting = f.ref({ accountId: added.id, generation: 1 });
			signIn(waiting, TOKEN, ["m1"], Date.now() - 1_000);
			// The hub waits before it asks for a renewal again, and a slow run may outlast that wait.
			refresh.mockRejectedValue(cause);
			for (let round = 1; round <= 2; round++) {
				expect(await sync(waiting)).toEqual(transient(1));
				expect((await readBody(waiting, "m1")).reply).toEqual(transient(20));
			}
		}
		expect(google.requests).toEqual([]);
	});

	it("asks for a raw message again that the hub failed to store", async () => {
		const { f, signIn, readBody } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		const lost = await readBody(f.ref(), "m1", true);
		expect(lost).toMatchObject({ reply: transient(80), ends: ["abort"] });
		expect((await readBody(f.ref(), "m1")).reply).toMatchObject({ kind: "result" });
	});

	it("gives up a raw message that takes too long, which is no crash of the plugin", async () => {
		const { f, google, crashes, signIn, readBody } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		// The plugin gives up after thirty seconds too, but counts them from the first call's end.
		google.steps.push((_response, answer) => void setTimeout(answer, 1_000), pass, pass, drip);
		const first = readBody(f.ref(), "m1");
		const late = await readBody(f.ref(), "m1");
		expect((await first).reply).toMatchObject({ kind: "result", units: 80 });
		expect(late.reply).toEqual(transient(80));
		expect(late.bytes.length).toBeGreaterThan(0);
		// The next call starts another process and doesn't wait for the old one to give up.
		expect((await readBody(f.ref(), "m1")).reply).toMatchObject({ kind: "result", units: 80 });
		await until(() => google.requests[3]?.closed === true);
		expect(late.ends).toEqual(["abort"]);
		expect(plugins().map(({ child, beside }) => [beside, isRunning(child)])).toEqual([
			[0, false],
			[0, true],
		]);
		expect(crashes()).toEqual([]);
	}, 120_000);

	it("passes on what Google refuses, with its wait and its cost", async () => {
		const { f, google, signIn, sync, readAll, readBody } = await setup();
		const account = f.ref();
		const { mail, add } = signIn(account, TOKEN, ["m1"]);
		const { cursor } = await readAll(account);
		const delta: SyncRequest = { mode: "delta", cursor };
		google.steps.push(refuse(403, "insufficientPermissions"));
		expect(await sync(account, delta)).toEqual({
			kind: "error",
			error: { code: "PERMISSION_DENIED" },
			units: 2,
		});
		google.steps.push(refuse(429, "rateLimitExceeded", { "retry-after": "7" }));
		expect(await sync(account, delta)).toEqual({
			kind: "error",
			error: { code: "RATE_LIMITED", retryAfterMs: 7_000 },
			units: 2,
		});
		const missing = await readBody(account, "missing");
		expect(missing.reply).toEqual({ kind: "error", error: { code: "NOT_FOUND" }, units: 20 });
		expect(missing.openRaw).not.toHaveBeenCalled();
		add("m2");
		mail.expireHistory(mail.historyId);
		expect(await sync(account, delta)).toMatchObject({
			error: { code: "CURSOR_EXPIRED" },
			units: 2,
		});
		expect(plugins()).toHaveLength(1);
	});

	it("stops a request when its call is cancelled, and goes on with the next call", async () => {
		const { f, google, entries, signIn, sync, readAll } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		google.steps.push(hang);
		const cancel = new AbortController();
		const reply = sync(f.ref(), INITIAL, cancel.signal);
		await until(() => google.requests.length === 1);
		cancel.abort();
		expect(await reply).toEqual(transient(1));
		await until(() => google.requests[0]?.closed === true);
		// The supervisor alone would leave the process five seconds to answer.
		await until(() => plugins().every(({ child }) => !isRunning(child)), 4_000);
		expect(await readAll(f.ref())).toMatchObject({ ids: ["m1"] });
		expect(plugins().map(({ child, beside }) => [beside, isRunning(child)])).toEqual([
			[0, false],
			[0, true],
		]);
		expect(entries.size).toBe(1);
	});

	it("replaces the process of an account that becomes read-only", async () => {
		const { f, google, entries, signIn, sync, readAll } = await setup();
		const before = f.ref();
		signIn(before, TOKEN, ["m1"]);
		await readAll(before);
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, mode: "read_only" }, f.generation),
		);
		const now = f.ref({ mode: "read_only", generation: f.generation + 1 });
		expect(await readAll(now)).toMatchObject({ ids: ["m1"] });
		expect(
			plugins().map(({ child, beside }) => [child.spawnargs.at(-1), beside, isRunning(child)]),
		).toEqual([
			["--account-mode=full", 0, false],
			["--account-mode=read_only", 0, true],
		]);
		expect([...entries.values()]).toMatchObject([
			{ generation: now.generation, accountMode: "read_only", profile: "gmail-readonly-v1" },
		]);
		google.requests.length = 0;
		expect(await sync(before)).toEqual(transient());
		expect(google.requests).toEqual([]);
	});

	it("reads two mailboxes of one plugin at the same time, each with its own sign-in", async () => {
		const { f, google, entries, signIn, readAll } = await setup();
		const one = f.ref();
		const added = f.email({
			mode: "read_only",
			alias: "dytest-second-mailbox",
			address: "dytest-second@example.invalid",
			pluginInstanceId: f.account.pluginInstanceId,
		});
		f.database.write((scope) => f.accounts.create(scope, added));
		const two = f.ref({ accountId: added.id, mode: added.mode, generation: 1 });
		signIn(one, "DYTEST-one", ["a1", "a2"]);
		signIn(two, "DYTEST-two", ["b1"]);
		const release = Promise.withResolvers<void>();
		google.steps.push((_response, answer) => void release.promise.then(answer));
		const waiting = readAll(one);
		await until(() => google.requests.length === 1);
		expect(await readAll(two)).toMatchObject({ ids: ["b1"] });
		expect([...entries.keys()].toSorted()).toEqual([one.accountId, two.accountId].toSorted());
		expect(plugins().map(({ child }) => isRunning(child))).toEqual([true, true]);
		release.resolve();
		expect(await waiting).toMatchObject({ ids: ["a1", "a2"] });
		expect(new Set(google.requests.map(({ token }) => token))).toEqual(
			new Set(["DYTEST-one", "DYTEST-two"]),
		);
	});

	it("ends the process of an account that was disconnected", async () => {
		const { f, channel, entries, signIn, readAll } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		await readAll(f.ref());
		channel.recheck();
		expect(await readAll(f.ref())).toMatchObject({ ids: ["m1"] });
		expect(plugins()).toHaveLength(1);
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, status: "paused" }, f.generation),
		);
		channel.recheck();
		await until(() => plugins().every(({ child }) => !isRunning(child)));
		expect(entries.size).toBe(0);
	});

	it("starts again after its process was killed", async () => {
		const { f, google, entries, signIn, sync, readAll } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		google.steps.push(hang);
		const reply = sync(f.ref());
		await until(() => google.requests.length === 1);
		plugins()[0]?.child.kill("SIGKILL");
		expect(await reply).toEqual(transient(1));
		expect(await readAll(f.ref())).toMatchObject({ ids: ["m1"] });
		expect(plugins().map(({ child }) => isRunning(child))).toEqual([false, true]);
		expect(entries.size).toBe(1);
	});

	it("closes in the middle of a call without leaving a process or an account behind", async () => {
		const { f, google, channel, entries, signIn, sync } = await setup();
		signIn(f.ref(), TOKEN, ["m1"]);
		google.steps.push(hang);
		const reply = sync(f.ref());
		await until(() => google.requests.length === 1);
		await channel.close();
		expect(await reply).toEqual(transient(1));
		expect(entries.size).toBe(0);
		expect(plugins().map(({ child }) => isRunning(child))).toEqual([false]);
		await until(() => google.requests[0]?.closed === true);
		expect(await sync(f.ref())).toEqual(transient());
		expect(plugins()).toHaveLength(1);
	});

	it("keeps a small mailbox and its bodies current through the sync service", async () => {
		const { box, f, clock, google, channel, signIn } = await setup();
		const { mail, add } = signIn(f.ref(), TOKEN, ["recent"]);
		add("earlier", rawMail("earlier"), 10 * DAY_MS);
		const { polling, workers } = createGmailSyncService({
			database: f.database,
			accounts: f.accounts,
			devices: f.devices,
			jobs: f.jobs,
			metadata: f.model,
			clock,
			channel,
			...bodyStores(box),
			gate: { state: () => "running" },
			served: ({ id }) => id === f.account.id,
		});
		cleanups.push(() => workers.stop());
		/** Lets the worker go on until the store shows it. */
		const shown = (done: () => boolean): Promise<void> =>
			until(() => {
				clock.advance(0);
				return done();
			}, 60_000);
		const ids = () => box.messages().map(({ providerId }) => providerId);
		const stored = () =>
			box
				.rows<{ id: string }>("SELECT provider_id AS id FROM content_parsed_messages")
				.map(({ id }) => id);
		workers.start();
		await shown(() => stored().length === 1);
		expect(ids().toSorted()).toEqual(["earlier", "recent"]);
		expect(stored()).toEqual(["recent"]);

		mail.deleteMessage("recent");
		clock.advance(1_000);
		add("late", rawMail("late"), 0);
		clock.advance(29_000);
		await shown(() => stored().includes("late"));
		expect(ids().toSorted()).toEqual(["earlier", "late"]);
		expect(polling.status(box.ref())).toEqual({
			historyId: mail.historyId,
			syncedAt: clock.wallMs(),
			stopCode: null,
		});
		expect(google.requests.every(({ token }) => token === TOKEN)).toBe(true);
		expect(plugins()).toHaveLength(1);
	});
});

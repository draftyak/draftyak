import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import {
	createGmailPluginChannel,
	PLUGIN_OFF_RETRY_MS,
} from "../../src/channels/gmail/plugin-channel.ts";
import type { GmailChannelReply } from "../../src/channels/gmail/sync-binding.ts";
import { GMAIL_MAX_CALL_UNITS } from "../../src/channels/gmail/sync-budget.ts";
import {
	type CredentialRefresh,
	CredentialRefreshError,
	type CredentialValue,
	CredentialVault,
} from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import type { ChannelProcess } from "../../src/plugins/activation/channel-processes.ts";
import { PluginActivationError } from "../../src/plugins/activation/index.ts";
import type { JsonMemberWriter } from "../../src/plugins/broker/blob/projection.ts";
import {
	type CallToolOptions,
	type InstanceOptions,
	type PluginActivation,
	type PluginHostRequestContext,
	PluginSupervisorError,
	type SupervisedProcess,
} from "../../src/plugins/supervisor/index.ts";
import { HubStore } from "../../src/store/store.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import { settle } from "../kernel/fake-clock.ts";
import { nativeBinding } from "../store/helpers.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST = { mode: "delta", cursor: "DYTEST-cursor" } as const;
const MESSAGE = { kind: "email", providerId: "DYTEST=m1" } as const;
const RAW_URL = `${API}/messages/DYTEST%3Dm1?format=raw`;
const RAW = { kind: "base64url-json-member", member: "raw" } as const;
const PAGE = { changes: [], cursor: "DYTEST-next", more: false };
/** All accounts of one installed plugin have the same one. */
const PLUGIN_INSTANCE = newId();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What the hub's list of processes asks the channel. */
type Entry = ChannelProcess & Required<Pick<ChannelProcess, "admit" | "serves" | "openRaw">>;

interface ToolCall {
	readonly tool: string;
	readonly args: unknown;
	readonly signal: AbortSignal;
	readonly invocation: unknown;
	readonly answer: (result: unknown) => void;
	readonly lose: () => void;
	/** Ends the call as the supervisor does at its limit: first its open requests, then the call. */
	readonly expire: () => void;
	readonly ended: AbortSignal;
}

/** Stands in for the supervisor's handle of one process. */
class StandInProcess {
	readonly instanceId: string;
	readonly generation: string;
	readonly accountMode: AccountMode | undefined;
	readonly calls: ToolCall[] = [];
	/** Settled once the process of a retired handle is gone. */
	readonly gone: PromiseWithResolvers<void> = Promise.withResolvers<void>();
	hasGone = false;
	retired = 0;
	stopped = 0;
	readonly #end = new AbortController();
	constructor(instanceId: string, generation: string, accountMode?: AccountMode) {
		this.instanceId = instanceId;
		this.generation = generation;
		this.accountMode = accountMode;
	}
	get signal(): AbortSignal {
		return this.#end.signal;
	}
	callTool(tool: string, args: unknown, options: CallToolOptions = {}): Promise<unknown> {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const signal = options.signal ?? new AbortController().signal;
		for (const [source, code] of [
			[signal, "CALL_CANCELLED"],
			[this.signal, "INSTANCE_RETIRED"],
		] as const) {
			const end = (): void => reject(new PluginSupervisorError(code));
			if (source.aborted) end();
			source.addEventListener("abort", end, { once: true });
		}
		const lose = (): void => reject(new PluginSupervisorError("PLUGIN_EXITED"));
		const end = new AbortController();
		const expire = (): void => {
			end.abort();
			reject(new PluginSupervisorError("CALL_TIMEOUT"));
		};
		const { invocation } = options;
		const ended = end.signal;
		this.calls.push({ tool, args, signal, invocation, answer: resolve, lose, expire, ended });
		return promise;
	}
	/** What the supervisor does when the plugin is switched off, or the owner's epoch ends. */
	revoke(): void {
		this.#end.abort();
	}
	async stop(): Promise<void> {
		this.stopped++;
	}
	async retire(): Promise<{ processes: number; cleanupFailures: number }> {
		this.retired++;
		this.revoke();
		await this.gone.promise;
		this.hasGone = true;
		return { processes: 1, cleanupFailures: 0 };
	}
}

/** Stands in for the switched-on plugin. */
class StandInPlugin {
	generation = "1";
	refusal: Error | undefined;
	/** Holds every start back until it settles. */
	starting: Promise<void> | undefined;
	/** Whether a retired process is gone at once. */
	quick = true;
	/** Whether the hub refuses the entries of new processes. */
	unwanted = false;
	readonly made: StandInProcess[] = [];
	readonly start = vi.fn(async (_id: string): Promise<PluginActivation> => {
		await this.starting;
		if (this.refusal) throw this.refusal;
		const { generation } = this;
		return {
			generation,
			instance: (id: string, options: InstanceOptions = {}) =>
				this.#instance(id, generation, options.accountMode) as unknown as SupervisedProcess,
		} as PluginActivation;
	});
	#instance(id: string, generation: string, mode?: AccountMode): StandInProcess {
		const last = this.made.findLast(({ instanceId }) => instanceId === id);
		if (last && !last.hasGone && !(last.signal.aborted && last.retired === 0))
			throw new PluginSupervisorError(
				last.signal.aborted ? "INSTANCE_RETIRED" : "INSTANCE_CONFLICT",
			);
		const process = new StandInProcess(id, generation, mode);
		if (this.quick) process.gone.resolve();
		this.made.push(process);
		return process;
	}
	last(): StandInProcess {
		const process = this.made.at(-1);
		if (process === undefined) throw new Error("No process was made");
		return process;
	}
}

async function openStore() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-gmail-channel-"));
	const masterKey = new MasterKey(randomBytes(32));
	const { accounts, credentials, gmailcredentials } = HUB_NAMESPACES;
	const migrations = { audit: HUB_NAMESPACES.audit, accounts, credentials, gmailcredentials };
	const filename = path.join(dir, "hub.db");
	const store = new HubStore({ filename, nativeBinding, masterKey, create: true, migrations });
	const audit = new AuditChain(masterKey.derive("audit"));
	cleanups.push(() => {
		store.close();
		audit.destroy();
		masterKey.destroy();
		rmSync(dir, { recursive: true, force: true });
	});
	for (const name of Object.keys(migrations)) await store.migrate(name);
	const vault = new CredentialVault(store, audit, masterKey);
	cleanups.push(() => vault.drain());
	return { store, vault };
}

const HOUR_MS = 3_600_000;
const googleTokens = (accessToken: string, expiresAt = Date.now() + HOUR_MS): CredentialValue => ({
	kind: "gmail-oauth",
	accessToken,
	refreshToken: "DYTEST-refresh",
	expiresAt,
});
interface Connected {
	readonly ref: MetadataAccountRef;
	readonly credential: string;
}

async function setup() {
	const { store, vault } = await openStore();
	const plugin = new StandInPlugin();
	const entries: Entry[] = [];
	const detached: Entry[] = [];
	const onChanged = vi.fn(async (_accountId: string) => {});
	const refresh = async () => {
		throw new Error("DYTEST no refresh");
	};
	const attach = (given: ChannelProcess) => {
		if (plugin.unwanted) throw new PluginActivationError("stale");
		const entry = given as Entry;
		entries.push(entry);
		return () => void detached.push(entry);
	};
	const channel = createGmailPluginChannel({
		plugins: { start: plugin.start, attach },
		store,
		vault,
		refresh,
		onChanged,
	});
	cleanups.push(() => {
		for (const { gone } of plugin.made) gone.resolve();
		return channel.close();
	});
	const run = (sql: string, ...bindings: (string | number | Uint8Array | null)[]): void =>
		void store.write((tx) => tx.run(sql, bindings));
	const ownerOf = (accountId: string) =>
		({ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" }) as const;
	function connect(mode: AccountMode = "full", expiresAt?: number): Connected {
		const accountId = newId();
		run("INSERT INTO accounts VALUES(?,?,?,1,'{}')", accountId, newId(), PLUGIN_INSTANCE);
		const credential = store.write((tx) =>
			vault.createInTransaction(tx, ownerOf(accountId), googleTokens("DYTEST-first", expiresAt)),
		);
		run("INSERT INTO gmail_credentials VALUES(?,?,?,NULL,NULL)", accountId, newId(), credential);
		const ref = {
			accountId,
			generation: 1,
			pluginInstanceId: PLUGIN_INSTANCE,
			ownerEpoch: 1,
			mode,
		};
		return { ref, credential };
	}
	/** Lends the account's token as the broker does for one request, and gives the one it got. */
	const lend = ({ ref, credential }: Connected, renew: CredentialRefresh = refresh) =>
		vault.withCredential(
			credential,
			ownerOf(ref.accountId),
			{ requestClass: "read", refresh: renew },
			(value) => ("accessToken" in value ? value.accessToken : undefined),
		);
	const revoke = ({ ref, credential }: Connected): void =>
		store.write((tx) =>
			vault.invalidateInTransaction(tx, credential, ownerOf(ref.accountId), "revoke"),
		);
	const replace = ({ ref, credential }: Connected, accessToken: string): void =>
		store.write((tx) =>
			vault.replaceInTransaction(tx, credential, ownerOf(ref.accountId), googleTokens(accessToken)),
		);
	/** Gives the account other tokens in a row of their own. */
	function reissue({ ref }: Connected): MetadataAccountRef {
		const credential = store.write((tx) =>
			vault.createInTransaction(tx, ownerOf(ref.accountId), googleTokens("DYTEST-other")),
		);
		run(
			"UPDATE gmail_credentials SET credential_ref=? WHERE account_id=?",
			credential,
			ref.accountId,
		);
		return ref;
	}
	function reinstall({ ref }: Connected): MetadataAccountRef {
		const pluginInstanceId = newId();
		run("UPDATE accounts SET plugin_instance_id=? WHERE id=?", pluginInstanceId, ref.accountId);
		return { ...ref, pluginInstanceId };
	}
	/** The account's record as it is after a change. */
	function change(ref: MetadataAccountRef, mode: AccountMode = ref.mode): MetadataAccountRef {
		run("UPDATE accounts SET generation=generation+1 WHERE id=?", ref.accountId);
		return { ...ref, generation: ref.generation + 1, mode };
	}
	const sync = (account: MetadataAccountRef, signal = new AbortController().signal) =>
		channel.sync({ account, jobId: newId(), signal, request: REQUEST });
	const writer = {
		write: vi.fn<JsonMemberWriter["write"]>(async () => {}),
		commit: vi.fn<JsonMemberWriter["commit"]>(async () => ({ ref: newId() })),
		abort: vi.fn<JsonMemberWriter["abort"]>(async () => {}),
	};
	const openRaw = vi.fn((): JsonMemberWriter => writer);
	const body = (account: MetadataAccountRef, signal = new AbortController().signal) =>
		channel.body({ account, jobId: newId(), signal, message: MESSAGE, openRaw });
	/** Starts a sync and gives what the process and its entry then see. */
	async function started(account: MetadataAccountRef, call = sync) {
		const reply = call(account);
		await settle();
		const process = plugin.last();
		const tool = process.calls.at(-1) as ToolCall;
		const entry = entries.at(-1) as Entry;
		return { reply, process, tool, entry, context: contextOf(process, tool) };
	}
	/** One whole call that asks Google once and ends with this answer. */
	async function answered(
		{ ref }: Connected,
		answer: unknown,
		meanwhile: () => void | Promise<void> = () => {},
	): Promise<GmailChannelReply> {
		const { entry, context, tool, reply } = await started(ref);
		entry.admit(get(`${API}/profile`), context);
		await meanwhile();
		tool.answer(answer);
		return reply;
	}
	return {
		channel,
		plugin,
		store,
		vault,
		entries,
		detached,
		onChanged,
		refresh,
		run,
		connect,
		lend,
		revoke,
		replace,
		reissue,
		reinstall,
		change,
		sync,
		body,
		openRaw,
		writer,
		started,
		answered,
	};
}

type Hub = Awaited<ReturnType<typeof setup>>;

/** What the supervisor says of a request, which ends with its call at the latest. */
const contextOf = (
	process: StandInProcess,
	{ invocation, ended }: ToolCall,
	answered?: AbortSignal,
): PluginHostRequestContext =>
	({
		invocation,
		instanceId: process.instanceId,
		generation: process.generation,
		kind: "channel",
		signal: AbortSignal.any([ended, ...(answered ? [answered] : [])]),
	}) as PluginHostRequestContext;
const get = (url: string, extra: Partial<HostFetchParams> = {}): HostFetchParams =>
	({ method: "GET", url, headers: [], ...extra }) as HostFetchParams;
const page = { structuredContent: PAGE, content: [] };
const refused = (code: string) => ({ isError: true, structuredContent: { code }, content: [] });
const transient = (units = 0, retryAfterMs?: number): GmailChannelReply => ({
	kind: "error",
	error: { code: "TRANSIENT", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
	units,
});
const signedOut = (units = 0): GmailChannelReply => ({
	kind: "error",
	error: { code: "AUTH_REVOKED" },
	units,
});
/** What the plugin would be told about a request. */
function admission(entry: Entry, params: HostFetchParams, at: PluginHostRequestContext) {
	try {
		entry.admit(params, at);
		return "admitted";
	} catch (error) {
		return (error as { code?: string }).code;
	}
}

describe("one process for each account", () => {
	it("starts with the account's first call and serves the next ones", async () => {
		const { plugin, entries, connect, started, sync, refresh } = await setup();
		const { ref, credential } = connect();
		expect(plugin.start).not.toHaveBeenCalled();
		const first = await started(ref);
		expect(plugin.start).toHaveBeenCalledWith("channel-gmail");
		expect(first.tool).toMatchObject({ tool: "channel_sync", args: REQUEST });
		first.tool.answer(page);
		expect(await first.reply).toEqual({ kind: "result", value: PAGE, units: 0 });
		const second = sync(ref);
		await settle();
		expect(plugin.made).toHaveLength(1);
		first.process.calls[1]?.answer(page);
		expect(await second).toMatchObject({ kind: "result" });
		expect(entries).toEqual([
			{
				process: first.process,
				accountId: ref.accountId,
				generation: 1,
				accountMode: "full",
				profile: "gmail-v1",
				credential,
				refresh,
				admit: expect.any(Function),
				serves: expect.any(Function),
				openRaw: expect.any(Function),
				changed: expect.any(Function),
			},
		]);
		expect(Object.isFrozen(entries[0])).toBe(true);
	});

	it("gives two accounts of one plugin instance a process each, by the account's id", async () => {
		const { plugin, entries, connect, sync } = await setup();
		const full = connect().ref;
		const reader = connect("read_only").ref;
		expect(full.pluginInstanceId).toBe(reader.pluginInstanceId);
		const replies = [sync(full), sync(reader)];
		await settle();
		expect(plugin.made.map(({ instanceId, accountMode }) => [instanceId, accountMode])).toEqual([
			[full.accountId, "full"],
			[reader.accountId, "read_only"],
		]);
		expect(
			entries.map(({ accountId, accountMode, profile }) => [accountId, accountMode, profile]),
		).toEqual([
			[full.accountId, "full", "gmail-v1"],
			[reader.accountId, "read_only", "gmail-readonly-v1"],
		]);
		for (const { calls } of plugin.made) calls[0]?.answer(page);
		expect(await Promise.all(replies)).toHaveLength(2);
	});

	it.each([
		["the account's mode", true],
		["the generation of its record", false],
	])("waits for the old process when %s changes", async (_what, toReadOnly) => {
		const { plugin, entries, detached, connect, change, started, sync } = await setup();
		plugin.quick = false;
		const { ref } = connect();
		const old = await started(ref);
		const now = change(ref, toReadOnly ? "read_only" : "full");
		const reply = sync(now);
		await settle();
		expect(old.process.retired).toBe(1);
		expect(await old.reply).toEqual(transient());
		expect(detached).toEqual([entries[0]]);
		expect(plugin.made).toHaveLength(1);
		old.process.gone.resolve();
		await settle();
		expect(plugin.made).toHaveLength(2);
		expect(entries[1]).toMatchObject({ generation: 2, accountMode: now.mode });
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
	});

	it.each([
		["credential", (account: Connected, hub: Hub) => hub.reissue(account)],
		["plugin instance", (account: Connected, hub: Hub) => hub.reinstall(account)],
		["owner's epoch", ({ ref }: Connected) => ({ ...ref, ownerEpoch: ref.ownerEpoch + 1 })],
		["mode", ({ ref }: Connected) => ({ ...ref, mode: "read_only" as const })],
	])("never keeps a process after a change of the %s alone", async (_what, alter) => {
		const hub = await setup();
		const { plugin, connect, started } = hub;
		const account = connect();
		const old = await started(account.ref);
		old.tool.answer(page);
		await old.reply;
		const now = await started(alter(account, hub));
		expect(old.process.retired).toBe(1);
		expect(plugin.made).toHaveLength(2);
		now.tool.answer(page);
		expect(await now.reply).toMatchObject({ kind: "result" });
	});

	it("replaces the process after another version of the plugin was approved", async () => {
		const { plugin, detached, entries, connect, started, sync } = await setup();
		const { ref } = connect();
		const old = await started(ref);
		old.tool.answer(page);
		await old.reply;
		plugin.generation = "2";
		const reply = sync(ref);
		await settle();
		expect(old.process.retired).toBe(1);
		expect(detached).toEqual([entries[0]]);
		expect(plugin.last()).toMatchObject({ generation: "2" });
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
	});

	it("makes a new process once the supervisor has revoked the old one", async () => {
		const { plugin, detached, entries, connect, started, sync } = await setup();
		const { ref } = connect();
		const { process, reply } = await started(ref);
		process.revoke();
		expect(await reply).toEqual(transient());
		expect(detached).toEqual([entries[0]]);
		const next = sync(ref);
		await settle();
		expect(plugin.made).toHaveLength(2);
		plugin.last().calls[0]?.answer(page);
		expect(await next).toMatchObject({ kind: "result" });
	});

	it("leaves the process alone for a call about the account as it was", async () => {
		const { plugin, connect, change, started, sync } = await setup();
		const { ref } = connect();
		const now = change(ref, "read_only");
		const { process } = await started(now);
		expect(await sync(ref)).toEqual(transient());
		expect(await sync({ ...now, pluginInstanceId: newId() })).toEqual(transient());
		expect(process.retired).toBe(0);
		expect(plugin.made).toHaveLength(1);
	});
});

describe("a call that no process can take", () => {
	it.each(["inactive", "files", "unavailable"] as const)(
		"waits while the plugin can't start (%s)",
		async (code) => {
			const { plugin, entries, connect, sync } = await setup();
			plugin.refusal = new PluginActivationError(code);
			const { ref } = connect();
			expect(await sync(ref)).toEqual(transient(0, PLUGIN_OFF_RETRY_MS));
			expect(plugin.start).toHaveBeenCalledTimes(1);
			expect(entries).toEqual([]);
			plugin.refusal = undefined;
			const reply = sync(ref);
			await settle();
			plugin.last().calls[0]?.answer(page);
			expect(await reply).toMatchObject({ kind: "result" });
		},
	);

	it("gives its process back when the hub doesn't take the entry", async () => {
		const { plugin, entries, connect, change, sync } = await setup();
		plugin.unwanted = true;
		const { ref } = connect();
		expect(await sync(ref)).toEqual(transient());
		expect(plugin.last()).toMatchObject({ retired: 1, calls: [] });
		plugin.unwanted = false;
		const now = change(ref, "read_only");
		const reply = sync(now);
		await settle();
		expect(entries).toMatchObject([{ accountId: now.accountId, accountMode: "read_only" }]);
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
	});

	it("tries again soon when an approval has overtaken the start", async () => {
		const { plugin, connect, sync } = await setup();
		plugin.refusal = new PluginActivationError("stale");
		expect(await sync(connect().ref)).toEqual(transient());
	});

	it("is temporary while an earlier process with the same id still ends", async () => {
		const { plugin, entries, connect, change, started, sync } = await setup();
		const { ref } = connect();
		const { process } = await started(ref);
		// The supervisor stops waiting for a process that outlives its limit, and keeps the id retired.
		vi.spyOn(process, "retire").mockImplementation(async () => {
			process.retired++;
			process.revoke();
			return { processes: 1, cleanupFailures: 1 };
		});
		const now = change(ref);
		expect(await sync(now)).toEqual(transient());
		expect(entries).toHaveLength(1);
		process.hasGone = true;
		const reply = sync(now);
		await settle();
		expect(plugin.made).toHaveLength(2);
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
	});

	it("needs a sign-in that still works", async () => {
		const { plugin, connect, revoke, run, sync } = await setup();
		const invalid = connect().ref;
		run(
			"UPDATE gmail_credentials SET invalid_at=1,delete_at=2 WHERE account_id=?",
			invalid.accountId,
		);
		expect(await sync(invalid)).toEqual(signedOut());
		const revoked = connect();
		revoke(revoked);
		expect(await sync(revoked.ref)).toEqual(signedOut());
		const deleted = connect();
		run("DELETE FROM credentials WHERE id=?", deleted.credential);
		expect(await sync(deleted.ref)).toEqual(signedOut());
		expect(plugin.made).toEqual([]);
	});

	it("goes out during a renewal, and waits for a later one when it was cut off", async () => {
		const { connect, lend, started } = await setup();
		const account = connect("full", 0);
		const renewal = Promise.withResolvers<CredentialValue>();
		const lent = lend(account, () => renewal.promise);
		await settle();
		const during = await started(account.ref);
		during.tool.answer(page);
		expect(await during.reply).toMatchObject({ kind: "result" });
		renewal.reject(new Error("DYTEST cut off"));
		await expect(lent).rejects.toThrow("Credential unavailable");
		for (const [code, meant] of [
			["AUTH_EXPIRED", transient(1)],
			["AUTH_REVOKED", transient(1)],
			// This one is about what the sign-in may do, and no renewal changes that.
			["PERMISSION_DENIED", { kind: "error", error: { code: "PERMISSION_DENIED" }, units: 1 }],
		] as const) {
			const { entry, context, tool, reply } = await started(account.ref);
			entry.admit(get(`${API}/profile`), context);
			tool.answer(refused(code));
			expect(await reply).toEqual(meant);
		}
	});
});

describe("the sign-in of a call that failed", () => {
	it.each([
		["that the hub refused", "PERMISSION_DENIED"],
		["that the plugin gave up", "TRANSIENT"],
		["that Google refused", "AUTH_EXPIRED"],
	])("has ended when it was lost during a call %s", async (_what, code) => {
		const { connect, revoke, run, started } = await setup();
		const invalidate = ({ ref }: Connected): void =>
			run(
				"UPDATE gmail_credentials SET invalid_at=1,delete_at=2 WHERE account_id=?",
				ref.accountId,
			);
		for (const lose of [revoke, invalidate]) {
			const account = connect();
			const { entry, context, tool, reply } = await started(account.ref);
			entry.admit(get(`${API}/profile`), context);
			lose(account);
			tool.answer(refused(code));
			expect(await reply).toEqual(signedOut(1));
		}
	});

	it("says nothing about an account that changed during the call", async () => {
		const { connect, change, started } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply } = await started(ref);
		entry.admit(get(`${API}/profile`), context);
		change(ref);
		tool.answer(refused("PERMISSION_DENIED"));
		expect(await reply).toEqual(transient(1));
	});

	it("goes on when only its renewal failed for now", async () => {
		const { connect, lend, started } = await setup();
		const account = connect("full", 0);
		const { tool, reply } = await started(account.ref);
		const failing = async () => Promise.reject(new CredentialRefreshError("temporary"));
		await expect(lend(account, failing)).rejects.toThrow("Credential unavailable");
		tool.answer(refused("RATE_LIMITED"));
		expect(await reply).toMatchObject({ error: { code: "RATE_LIMITED" } });
	});

	it.each(["AUTH_EXPIRED", "AUTH_REVOKED"])(
		"is renewed once after %s, and given up when Google refuses the renewed one too",
		async (code) => {
			const { answered, connect, lend } = await setup();
			for (const proof of [page, refused("NOT_FOUND")]) {
				const account = connect();
				const renew = vi.fn(async () => googleTokens("DYTEST-renewed"));
				expect(await lend(account, renew)).toBe("DYTEST-first");
				expect(await answered(account, refused(code))).toEqual(transient(1));
				expect(await lend(account, renew)).toBe("DYTEST-renewed");
				// Google takes the new token, so a later refusal is again a first one.
				await answered(account, proof);
				expect(await answered(account, refused(code))).toEqual(transient(1));
				expect(await lend(account, renew)).toBe("DYTEST-renewed");
				expect(renew).toHaveBeenCalledTimes(2);
				expect(await answered(account, refused(code))).toEqual({
					kind: "error",
					error: { code: "AUTH_EXPIRED" },
					units: 1,
				});
				expect(await lend(account, renew)).toBe("DYTEST-renewed");
				expect(renew).toHaveBeenCalledTimes(2);
			}
		},
	);

	it("counts a refusal of a token that its own call renewed", async () => {
		const { answered, connect, lend } = await setup();
		const renew = async () => googleTokens("DYTEST-renewed");
		// Google's clock may also be a little ahead of the time in the token.
		for (const account of [connect(), connect("full", 0)]) {
			expect(await answered(account, refused("AUTH_EXPIRED"))).toEqual(transient(1));
			const last = answered(account, refused("AUTH_EXPIRED"), async () => {
				expect(await lend(account, renew)).toBe("DYTEST-renewed");
			});
			expect(await last).toMatchObject({ error: { code: "AUTH_EXPIRED" } });
		}
	});

	it.each(["AUTH_EXPIRED", "PERMISSION_DENIED"])(
		"isn't judged by %s when it was replaced during the call",
		async (code) => {
			const { answered, connect, lend, replace } = await setup();
			const account = connect();
			const reply = answered(account, refused(code), () => replace(account, "DYTEST-new"));
			expect(await reply).toEqual(transient(1));
			expect(await lend(account)).toBe("DYTEST-new");
		},
	);

	it("isn't given up for a refusal from before its renewal", async () => {
		const { answered, body, connect, lend, started } = await setup();
		const account = connect();
		const { entry, context, tool, reply, process } = await started(account.ref);
		const waiting = body(account.ref);
		await settle();
		entry.admit(get(`${API}/profile`), context);
		tool.answer(refused("AUTH_EXPIRED"));
		expect(await reply).toEqual(transient(1));
		await lend(account, async () => googleTokens("DYTEST-renewed"));
		const second = process.calls[1] as ToolCall;
		entry.admit(get(`${API}/profile`), contextOf(process, second));
		second.answer(refused("AUTH_EXPIRED"));
		expect(await waiting).toEqual(transient(1));
		expect(await answered(account, page)).toMatchObject({ kind: "result" });
	});

	it("isn't judged by a refusal that Google can't have given", async () => {
		const { connect, lend, started } = await setup();
		const account = connect();
		for (const code of ["PERMISSION_DENIED", "AUTH_EXPIRED", "AUTH_REVOKED"]) {
			const { tool, reply } = await started(account.ref);
			tool.answer(refused(code));
			expect(await reply).toEqual(transient());
		}
		expect(await lend(account)).toBe("DYTEST-first");
	});
});

describe("requests to Google", () => {
	it("are admitted only while the call that makes them runs", async () => {
		const { connect, started, plugin } = await setup();
		const one = await started(connect().ref);
		const other = await started(connect().ref);
		const request = get(`${API}/profile`);
		expect(one.entry.serves(one.context)).toBe(false);
		expect(admission(one.entry, request, other.context)).toBe("DENIED");
		expect(admission(one.entry, request, { ...one.context, invocation: undefined })).toBe("DENIED");
		expect(admission(one.entry, request, one.context)).toBe("admitted");
		expect(one.entry.serves(one.context)).toBe(true);
		expect(one.entry.serves({ ...one.context })).toBe(false);
		one.tool.answer(page);
		expect(await one.reply).toMatchObject({ units: 1 });
		expect(one.entry.serves(one.context)).toBe(false);
		expect(admission(one.entry, request, one.context)).toBe("DENIED");
		expect(plugin.made).toHaveLength(2);
	});

	const costs: readonly (readonly [string, number])[] = [
		["profile", 1],
		["history?startHistoryId=5&maxResults=500", 2],
		["messages?maxResults=500&pageToken=x", 5],
		["messages/m1?format=metadata", 20],
		["messages/m1?format=minimal", 20],
		["messages/m1?format=raw", 60],
		["messages/m1?format=full", 60],
		["messages/m1", 60],
		["messages/m1?format=metadata&format=raw", 60],
		["messages/m1/attachments/a1", 60],
		["threads/t1?format=minimal", 40],
		["threads/t1?format=full", 60],
		["threads", 60],
		["labels", 60],
		["labels/INBOX?format=metadata", 60],
	];
	it.each(costs)("cost what Google says for %s", async (target, units) => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref);
		expect(admission(entry, get(`${API}/${target}`), context)).toBe("admitted");
		tool.answer(page);
		expect(await reply).toMatchObject({ kind: "result", units });
	});

	it("never change the mailbox, use a ticket or save anything else", async () => {
		const { connect, started, body, openRaw } = await setup();
		const { ref } = connect();
		const sync = await started(ref);
		const refused = [
			get("https://example.com/gmail/v1/users/me/profile"),
			get(`${API}/profile/`),
			get(`${API}/profile?alt=media`),
			get(`${API}/settings/filters`),
			get(`${API}/messages/m1`, { method: "DELETE" }),
			get(`${API}/messages/send`, { method: "POST" }),
			get(`${API}/messages/m1/modify`, { method: "POST" }),
			get(`${API}/messages/batchModify`, { method: "POST" }),
			get(`${API}/threads/t1/modify`, { method: "POST" }),
			get(`${API}/profile`, { sendTicket: "DYTEST-ticket" }),
			get(`${API}/messages/send`, { method: "POST", sendTicket: "DYTEST-ticket" }),
			get(RAW_URL, { saveAs: RAW }),
			get(`${API}/profile`, { saveAs: "blob" }),
		];
		for (const params of refused)
			expect(admission(sync.entry, params, sync.context)).toBe("DENIED");
		expect(sync.entry.serves(sync.context)).toBe(false);
		sync.tool.answer(page);
		expect(await sync.reply).toMatchObject({ units: 0 });

		const read = await started(ref, body);
		const unasked = [
			get(RAW_URL, { saveAs: "blob" }),
			get(RAW_URL, { saveAs: { ...RAW, member: "snippet" } as never }),
			get(`${API}/messages/DYTEST%3Dm1?format=full`, { saveAs: RAW }),
			get(`${API}/messages/DYTEST-m2?format=raw`, { saveAs: RAW }),
			get(`${API}/threads/DYTEST%3Dm1?format=raw`, { saveAs: RAW }),
		];
		for (const params of unasked)
			expect(admission(read.entry, params, read.context)).toBe("DENIED");
		expect(() => read.entry.openRaw(read.context)).toThrow("refused");
		expect(openRaw).not.toHaveBeenCalled();
	});

	it("end when one call has cost more than any call may", async () => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref);
		const most = Math.floor(GMAIL_MAX_CALL_UNITS / 60);
		for (let sent = 0; sent < most; sent++) entry.admit(get(`${API}/labels`), context);
		expect(admission(entry, get(`${API}/labels`), context)).toBe("TOO_LARGE");
		expect(admission(entry, get(`${API}/messages/m1?format=metadata`), context)).toBe("admitted");
		tool.lose();
		expect(await reply).toEqual(transient(most * 60 + 20));
	});
});

describe("the raw message", () => {
	it("goes to the running call's own writer, once", async () => {
		const { connect, started, body, openRaw, writer } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply } = await started(ref, body);
		expect(tool).toMatchObject({ tool: "channel_body_fetch", args: { message: MESSAGE } });
		expect(admission(entry, get(`${API}/messages/DYTEST%3Dm1?format=metadata`), context)).toBe(
			"admitted",
		);
		expect(() => entry.openRaw(context)).toThrow("refused");
		// Two at once: only the first response can be saved.
		const [one, other, unknown] = [{ ...context }, { ...context }, { ...context }];
		for (const at of [one, other])
			expect(admission(entry, get(RAW_URL, { saveAs: RAW }), at)).toBe("admitted");
		expect(() => entry.openRaw(unknown)).toThrow("refused");
		const saving = entry.openRaw(one);
		const { signal } = new AbortController();
		const bytes = Buffer.from("DYTEST raw");
		await saving.write(bytes, signal);
		// Whatever else a writer is ever told has to reach the store as well.
		const told = [signal, "DYTEST more"] as unknown as [AbortSignal];
		expect(await saving.commit(...told)).toEqual(await writer.commit.mock.results[0]?.value);
		await saving.abort();
		expect(writer.write.mock.calls).toEqual([[bytes, signal]]);
		expect(writer.commit.mock.calls).toEqual([told]);
		expect(writer.abort).toHaveBeenCalledTimes(1);
		expect(() => entry.openRaw(other)).toThrow("refused");
		expect(admission(entry, get(RAW_URL, { saveAs: RAW }), context)).toBe("DENIED");
		expect(openRaw).toHaveBeenCalledTimes(1);
		tool.answer({ structuredContent: { message: { kind: "email.message" } } });
		expect(await reply).toEqual({
			kind: "result",
			value: { message: { kind: "email.message" } },
			units: 140,
		});
	});

	it.each(["open", "write", "commit"] as const)(
		"is asked for again when the hub couldn't store it (%s)",
		async (step) => {
			const { connect, started, body, openRaw, writer } = await setup();
			const full = new Error("DYTEST disk full");
			if (step === "open")
				openRaw.mockImplementationOnce(() => {
					throw full;
				});
			else writer[step].mockRejectedValueOnce(full);
			const { entry, context, tool, reply } = await started(connect().ref, body);
			entry.admit(get(RAW_URL, { saveAs: RAW }), context);
			const { signal } = new AbortController();
			const save = async () => {
				const saving = entry.openRaw(context);
				await saving.write(Buffer.from("DYTEST raw"), signal);
				await saving.commit(signal);
			};
			await expect(save()).rejects.toThrow("disk full");
			// The broker tells the plugin no more than that its request was refused.
			tool.answer(refused("PERMISSION_DENIED"));
			expect(await reply).toEqual(transient(60));
		},
	);

	it("has nowhere to go once its call has ended, nor to another call's place", async () => {
		const { connect, started, body, openRaw } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply, process } = await started(ref, body);
		entry.admit(get(RAW_URL, { saveAs: RAW }), context);
		const other = body(ref);
		await settle();
		tool.lose();
		expect(await reply).toEqual(transient(60));
		expect(() => entry.openRaw(context)).toThrow("refused");
		expect(openRaw).not.toHaveBeenCalled();
		process.calls[1]?.answer(page);
		expect(await other).toMatchObject({ kind: "result", units: 0 });
	});
});

describe("what a call answers with", () => {
	it.each([
		[{ code: "RATE_LIMITED", retryAfterMs: 7_000, detail: "DYTEST text" }, "RATE_LIMITED", 7_000],
		[{ code: "CURSOR_EXPIRED" }, "CURSOR_EXPIRED", undefined],
		[{ code: "NOT_FOUND", detail: "DYTEST text" }, "NOT_FOUND", undefined],
		[{ code: "PERMISSION_DENIED" }, "PERMISSION_DENIED", undefined],
		[{ code: "DYTEST_UNKNOWN" }, "TRANSIENT", undefined],
		[{ code: "NOT_FOUND", retryAfterMs: -1 }, "TRANSIENT", undefined],
		["DYTEST text", "TRANSIENT", undefined],
		[undefined, "TRANSIENT", undefined],
	])("takes only the code and the wait from the plugin's error %j", async (error, code, wait) => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref);
		entry.admit(get(`${API}/profile`), context);
		tool.answer({ isError: true, structuredContent: error, content: [{ text: "DYTEST text" }] });
		expect(await reply).toEqual({
			kind: "error",
			error: { code, ...(wait === undefined ? {} : { retryAfterMs: wait }) },
			units: 1,
		});
	});

	it.each([null, "DYTEST", {}, { structuredContent: null }, { isError: "no", ...page }])(
		"is a failed call when the tool's answer is %j",
		async (answer) => {
			const { connect, started } = await setup();
			const { tool, reply } = await started(connect().ref);
			tool.answer(answer);
			expect(await reply).toEqual(transient());
		},
	);

	it("is temporary when the process is lost, and the next call uses the same handle", async () => {
		const { plugin, connect, started, sync } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply, process } = await started(ref);
		entry.admit(get(`${API}/messages`), context);
		tool.lose();
		expect(await reply).toEqual(transient(5));
		const next = sync(ref);
		await settle();
		expect(plugin.made).toHaveLength(1);
		process.calls[1]?.answer(page);
		expect(await next).toMatchObject({ kind: "result", units: 0 });
	});

	it("drops an answer that comes as its process is taken away", async () => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply, process } = await started(connect().ref);
		entry.admit(get(`${API}/profile`), context);
		tool.answer(page);
		process.revoke();
		expect(await reply).toEqual(transient(1));
	});
});

describe("a cancelled call", () => {
	it("tells the plugin, whose process the next call doesn't wait for", async () => {
		const { plugin, connect, started, sync } = await setup();
		const cancel = new AbortController();
		const { ref } = connect();
		const call = (account: MetadataAccountRef) => sync(account, cancel.signal);
		const { tool, reply, process } = await started(ref, call);
		expect(tool.signal.aborted).toBe(false);
		cancel.abort();
		expect(tool.signal.aborted).toBe(true);
		expect(await reply).toEqual(transient());
		expect(process.stopped).toBe(1);
		const next = sync(ref);
		await settle();
		expect(plugin.made).toHaveLength(1);
		process.calls[1]?.answer(page);
		expect(await next).toMatchObject({ kind: "result" });
		expect(process.stopped).toBe(1);
	});

	it("leaves the process alone while another call needs it", async () => {
		const { connect, started, sync, body } = await setup();
		const cancel = new AbortController();
		const { ref } = connect();
		const call = (account: MetadataAccountRef) => sync(account, cancel.signal);
		const { reply, process } = await started(ref, call);
		const other = body(ref);
		await settle();
		cancel.abort();
		expect(await reply).toEqual(transient());
		expect(process.stopped).toBe(0);
		process.calls[1]?.answer(page);
		expect(await other).toMatchObject({ kind: "result" });
	});

	it("starts nothing when it was cancelled before", async () => {
		const { plugin, connect, sync } = await setup();
		expect(await sync(connect().ref, AbortSignal.abort())).toEqual(transient());
		expect(plugin.start).not.toHaveBeenCalled();
	});

	it("doesn't wait for a plugin that is still starting", async () => {
		const { plugin, connect, sync } = await setup();
		const start = Promise.withResolvers<void>();
		plugin.starting = start.promise;
		const cancel = new AbortController();
		const { ref } = connect();
		const reply = sync(ref, cancel.signal);
		await settle();
		cancel.abort();
		expect(await reply).toEqual(transient());
		start.resolve();
		const next = sync(ref);
		await settle();
		expect(plugin.last().calls).toHaveLength(1);
		plugin.last().calls[0]?.answer(page);
		expect(await next).toMatchObject({ kind: "result" });
	});
});

describe("a call that runs over the supervisor's limit", () => {
	it("ends the process at once, as the supervisor would soon count a crash", async () => {
		const { plugin, connect, started, sync, body } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply, process } = await started(ref, body);
		const waiting = sync(ref);
		await settle();
		entry.admit(get(`${API}/messages/DYTEST%3Dm1?format=metadata`), context);
		tool.expire();
		expect(await reply).toEqual(transient(20));
		expect(process.stopped).toBe(1);
		process.calls[1]?.lose();
		expect(await waiting).toEqual(transient());
		const next = sync(ref);
		await settle();
		expect(plugin.made).toHaveLength(1);
		process.calls[2]?.answer(page);
		expect(await next).toMatchObject({ kind: "result" });
		expect(process.stopped).toBe(1);
	});

	it("leaves the process to the call that it waited behind", async () => {
		const { connect, started, body } = await setup();
		const { ref } = connect();
		const { tool, reply, process } = await started(ref);
		const waiting = body(ref);
		await settle();
		process.calls[1]?.expire();
		expect(await waiting).toEqual(transient());
		expect(process.stopped).toBe(0);
		tool.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
	});
});

it("passes a reported change on for its own account until the process ends", async () => {
	const { connect, started, onChanged } = await setup();
	const { ref } = connect();
	const { entry, process } = await started(ref);
	await entry.changed();
	expect(onChanged.mock.calls).toEqual([[ref.accountId]]);
	process.revoke();
	await entry.changed();
	expect(onChanged).toHaveBeenCalledTimes(1);
});

describe("a look at the accounts", () => {
	it("ends the processes that no account needs any more, with the calls they run", async () => {
		const { channel, plugin, entries, detached, connect, change, revoke, run, started } =
			await setup();
		const [gone, changed, signedOutOne, kept] = [connect(), connect(), connect(), connect()];
		const calls = [];
		for (const { ref } of [gone, changed, signedOutOne, kept]) calls.push(await started(ref));
		channel.recheck();
		await settle();
		expect(plugin.made.map(({ retired }) => retired)).toEqual([0, 0, 0, 0]);

		run("UPDATE accounts SET account_json=NULL WHERE id=?", gone.ref.accountId);
		change(changed.ref);
		revoke(signedOutOne);
		channel.recheck();
		await settle();
		expect(plugin.made.map(({ retired }) => retired)).toEqual([1, 1, 1, 0]);
		expect(detached).toEqual(entries.slice(0, 3));
		expect(await Promise.all(calls.slice(0, 3).map(({ reply }) => reply))).toEqual([
			transient(),
			transient(),
			signedOut(),
		]);
		calls[3]?.tool.answer(page);
		expect(await calls[3]?.reply).toMatchObject({ kind: "result" });
	});

	it("waits for the start of a process, and leaves a new one alone", async () => {
		const { channel, plugin, connect, change, started, sync } = await setup();
		const { ref } = connect();
		const old = await started(ref);
		plugin.quick = false;
		const reply = sync(change(ref));
		channel.recheck();
		await settle();
		expect(old.process.retired).toBe(1);
		old.process.gone.resolve();
		await settle();
		expect(plugin.made).toHaveLength(2);
		expect(plugin.last().retired).toBe(0);
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
		for (const { gone } of plugin.made) gone.resolve();
	});

	it("survives a store that can't be read", async () => {
		const { channel, plugin, connect, started, store } = await setup();
		const { tool, reply } = await started(connect().ref);
		const broken = vi.spyOn(store, "read").mockImplementation(() => {
			throw new Error("DYTEST closed");
		});
		channel.recheck();
		await settle();
		expect(plugin.last().retired).toBe(0);
		tool.answer(refused("NOT_FOUND"));
		expect(await reply).toEqual(transient());
		broken.mockRestore();
	});
});

describe("closing", () => {
	it("ends the calls, waits for every process and takes no more calls", async () => {
		const { channel, plugin, entries, detached, connect, started, sync, body } = await setup();
		plugin.quick = false;
		const one = await started(connect().ref);
		const two = await started(connect("read_only").ref, body);
		const closing = channel.close();
		const closed = vi.fn();
		void closing.then(closed);
		expect(await Promise.all([one.reply, two.reply])).toEqual([transient(), transient()]);
		await settle();
		expect(detached).toEqual(entries);
		expect(plugin.made.map(({ retired }) => retired)).toEqual([1, 1]);
		expect(await sync(connect().ref)).toEqual(transient());
		one.process.gone.resolve();
		await settle();
		expect(closed).not.toHaveBeenCalled();
		two.process.gone.resolve();
		await closing;
		expect(channel.close()).toBe(closing);
		expect(plugin.made).toHaveLength(2);
	});

	it("doesn't wait for a plugin that never starts, nor start its process later", async () => {
		const { channel, plugin, connect, sync } = await setup();
		const start = Promise.withResolvers<void>();
		plugin.starting = start.promise;
		const reply = sync(connect().ref);
		await settle();
		await channel.close();
		expect(await reply).toEqual(transient());
		start.resolve();
		await settle();
		expect(plugin.made).toEqual([]);
	});

	it("makes no process for a call that waited for the end of the old one", async () => {
		const { channel, plugin, connect, change, started, sync } = await setup();
		plugin.quick = false;
		const { ref } = connect();
		const old = await started(ref);
		const reply = sync(change(ref));
		await settle();
		const closing = channel.close();
		old.process.gone.resolve();
		await closing;
		expect(await reply).toEqual(transient());
		expect(plugin.made).toHaveLength(1);
	});
});

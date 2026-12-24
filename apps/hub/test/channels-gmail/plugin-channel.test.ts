import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createGmailPluginChannel,
	type GmailPluginEntry,
	PLUGIN_OFF_RETRY_MS,
} from "../../src/channels/gmail/plugin-channel.ts";
import type { GmailChannelReply } from "../../src/channels/gmail/sync-binding.ts";
import { GMAIL_MAX_CALL_UNITS } from "../../src/channels/gmail/sync-budget.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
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

interface ToolCall {
	readonly tool: string;
	readonly args: unknown;
	readonly signal: AbortSignal;
	readonly invocation: unknown;
	readonly answer: (result: unknown) => void;
	readonly lose: () => void;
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
		const { invocation } = options;
		this.calls.push({ tool, args, signal, invocation, answer: resolve, lose });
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
	const { audit, accounts, credentials, gmailcredentials } = HUB_NAMESPACES;
	const migrations = { audit, accounts, credentials, gmailcredentials };
	const filename = path.join(dir, "hub.db");
	const store = new HubStore({ filename, nativeBinding, masterKey, create: true, migrations });
	cleanups.push(() => {
		store.close();
		masterKey.destroy();
		rmSync(dir, { recursive: true, force: true });
	});
	for (const name of Object.keys(migrations)) await store.migrate(name);
	return store;
}

async function setup() {
	const store = await openStore();
	const plugin = new StandInPlugin();
	const entries: GmailPluginEntry[] = [];
	const detached: GmailPluginEntry[] = [];
	const onChanged = vi.fn(async (_accountId: string) => {});
	const refresh = async () => {
		throw new Error("DYTEST no refresh");
	};
	const channel = createGmailPluginChannel({
		activations: plugin,
		store,
		attach: (entry) => {
			if (plugin.unwanted) throw new Error("DYTEST not taken");
			entries.push(entry);
			return () => void detached.push(entry);
		},
		refresh,
		onChanged,
	});
	cleanups.push(() => {
		for (const { gone } of plugin.made) gone.resolve();
		return channel.close();
	});
	const run = (sql: string, ...bindings: (string | number | Uint8Array | null)[]): void =>
		void store.write((tx) => tx.run(sql, bindings));
	function connect(mode: AccountMode = "full"): { ref: MetadataAccountRef; credential: string } {
		const accountId = newId();
		const credential = newId();
		run("INSERT INTO accounts VALUES(?,?,?,1,'{}')", accountId, newId(), PLUGIN_INSTANCE);
		run(
			"INSERT INTO credentials(id,owner_kind,owner_id,kind,generation,status,value) VALUES(?,'account',?,'gmail-oauth',1,'active',?)",
			credential,
			accountId,
			randomBytes(40),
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
	/** The account's record as it is after a change. */
	function change(ref: MetadataAccountRef, mode: AccountMode = ref.mode): MetadataAccountRef {
		run("UPDATE accounts SET generation=generation+1 WHERE id=?", ref.accountId);
		return { ...ref, generation: ref.generation + 1, mode };
	}
	const sync = (account: MetadataAccountRef, signal = new AbortController().signal) =>
		channel.sync({ account, jobId: newId(), signal, request: REQUEST });
	const openRaw = vi.fn((): JsonMemberWriter => ({}) as JsonMemberWriter);
	const body = (account: MetadataAccountRef, signal = new AbortController().signal) =>
		channel.body({ account, jobId: newId(), signal, message: MESSAGE, openRaw });
	/** Starts a sync and gives what the process and its entry then see. */
	async function started(account: MetadataAccountRef, call = sync) {
		const reply = call(account);
		await settle();
		const process = plugin.last();
		const tool = process.calls.at(-1) as ToolCall;
		const entry = entries.at(-1) as GmailPluginEntry;
		return { reply, process, tool, entry, context: contextOf(process, tool) };
	}
	return {
		channel,
		plugin,
		entries,
		detached,
		onChanged,
		refresh,
		run,
		connect,
		change,
		sync,
		body,
		openRaw,
		started,
	};
}

const contextOf = (process: StandInProcess, { invocation }: ToolCall): PluginHostRequestContext =>
	({
		invocation,
		instanceId: process.instanceId,
		generation: process.generation,
		kind: "channel",
	}) as PluginHostRequestContext;
const get = (url: string, extra: Partial<HostFetchParams> = {}): HostFetchParams =>
	({ method: "GET", url, headers: [], ...extra }) as HostFetchParams;
const page = { structuredContent: PAGE, content: [] };
const transient = (units = 0, retryAfterMs?: number): GmailChannelReply => ({
	kind: "error",
	error: { code: "TRANSIENT", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
	units,
});
/** What the plugin would be told about a request. */
function admission(entry: GmailPluginEntry, params: HostFetchParams, at: PluginHostRequestContext) {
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
				account: ref,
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
		expect(Object.isFrozen(entries[0]?.account)).toBe(true);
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
		expect(entries.map(({ account, profile }) => [account, profile])).toEqual([
			[full, "gmail-v1"],
			[reader, "gmail-readonly-v1"],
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
		expect(entries[1]?.account).toEqual(now);
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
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
		expect(entries.map(({ account }) => account)).toEqual([now]);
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
		const { plugin, connect, run, sync } = await setup();
		const signedOut = { kind: "error", error: { code: "AUTH_REVOKED" }, units: 0 };
		const invalid = connect().ref;
		run(
			"UPDATE gmail_credentials SET invalid_at=1,delete_at=2 WHERE account_id=?",
			invalid.accountId,
		);
		expect(await sync(invalid)).toEqual(signedOut);
		const revoked = connect();
		run("UPDATE credentials SET status='revoked',value=NULL WHERE id=?", revoked.credential);
		expect(await sync(revoked.ref)).toEqual(signedOut);
		const deleted = connect();
		run("DELETE FROM credentials WHERE id=?", deleted.credential);
		expect(await sync(deleted.ref)).toEqual(signedOut);
		expect(plugin.made).toEqual([]);
		const refreshing = connect();
		run("UPDATE credentials SET status='refreshing' WHERE id=?", refreshing.credential);
		const reply = sync(refreshing.ref);
		await settle();
		plugin.last().calls[0]?.answer(page);
		expect(await reply).toMatchObject({ kind: "result" });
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
		["profile?alt=media", 60],
		["settings/filters", 60],
	];
	it.each(costs)("cost what Google says for %s", async (target, units) => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref);
		expect(admission(entry, get(`${API}/${target}`), context)).toBe("admitted");
		tool.answer(page);
		expect(await reply).toMatchObject({ kind: "result", units });
	});

	it("cost the highest price when the broker is the one to refuse them", async () => {
		const { connect, started } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref);
		const others = [
			get("https://example.com/gmail/v1/users/me/profile"),
			get(`${API}/profile/`),
			get(`${API}/messages/m1`, { method: "DELETE" }),
			get(`${API}/messages/send`, { method: "POST" }),
		];
		for (const params of others) expect(admission(entry, params, context)).toBe("admitted");
		tool.lose();
		expect(await reply).toEqual(transient(4 * 60));
	});

	it("never change the mailbox, use a ticket or save anything else", async () => {
		const { connect, started, body, openRaw } = await setup();
		const { ref } = connect();
		const sync = await started(ref);
		const refused = [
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
		expect(() => read.entry.openRaw()).toThrow("refused");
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
		const { connect, started, body, openRaw } = await setup();
		const { ref } = connect();
		const { entry, context, tool, reply } = await started(ref, body);
		expect(tool).toMatchObject({ tool: "channel_body_fetch", args: { message: MESSAGE } });
		expect(admission(entry, get(`${API}/messages/DYTEST%3Dm1?format=metadata`), context)).toBe(
			"admitted",
		);
		expect(() => entry.openRaw()).toThrow("refused");
		// Two at once: only the first response can be saved.
		for (let request = 0; request < 2; request++)
			expect(admission(entry, get(RAW_URL, { saveAs: RAW }), context)).toBe("admitted");
		expect(entry.openRaw()).toBe(openRaw.mock.results[0]?.value);
		expect(() => entry.openRaw()).toThrow("refused");
		expect(admission(entry, get(RAW_URL, { saveAs: RAW }), context)).toBe("DENIED");
		expect(openRaw).toHaveBeenCalledTimes(1);
		tool.answer({ structuredContent: { message: { kind: "email.message" } } });
		expect(await reply).toEqual({
			kind: "result",
			value: { message: { kind: "email.message" } },
			units: 140,
		});
	});

	it("has nowhere to go once its call has ended", async () => {
		const { connect, started, body, openRaw } = await setup();
		const { entry, context, tool, reply } = await started(connect().ref, body);
		entry.admit(get(RAW_URL, { saveAs: RAW }), context);
		tool.lose();
		expect(await reply).toEqual(transient(60));
		expect(() => entry.openRaw()).toThrow("refused");
		expect(openRaw).not.toHaveBeenCalled();
	});
});

describe("what a call answers with", () => {
	it.each([
		[{ code: "RATE_LIMITED", retryAfterMs: 7_000, detail: "DYTEST text" }, "RATE_LIMITED", 7_000],
		[{ code: "CURSOR_EXPIRED" }, "CURSOR_EXPIRED", undefined],
		[{ code: "NOT_FOUND", detail: "DYTEST text" }, "NOT_FOUND", undefined],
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

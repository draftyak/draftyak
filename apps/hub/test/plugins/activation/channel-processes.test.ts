import type { Account } from "@draftyak/protocol/entities/account";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeAccounts } from "../../../src/accounts/records.ts";
import { EventLog } from "../../../src/events/log.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../../src/kernel/namespaces.ts";
import {
	type ChannelProcess,
	type ChannelProcesses,
	createChannelProcesses,
} from "../../../src/plugins/activation/channel-processes.ts";
import type { JsonMemberWriter } from "../../../src/plugins/broker/blob/index.ts";
import {
	PluginHostRefusal,
	type PluginHostRequestContext,
	type SupervisedProcess,
} from "../../../src/plugins/supervisor/index.ts";
import { fixture as nativeFixture, owner } from "../../authz/native-fixture.ts";
import { ulid } from "../supervisor-helpers.ts";
import { outcome, plugin, removeFixtures, World } from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.0.1");
const slack = plugin("channel-slack");

type Changes = Partial<Pick<Account, "alias" | "mode" | "status" | "pluginInstanceId">>;
const worlds: World[] = [];
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});
/** A hub with the Gmail plugin switched on and one account connected through it. */
async function connected() {
	const world = await World.open([gmail, newer, slack], (migrations) =>
		nativeFixture({ ...migrations, accounts: HUB_NAMESPACES.accounts }),
	);
	worlds.push(world);
	const { database } = world.current;
	const { registry: devices, audit } = world.native;
	const wall = (): number => world.clock.wallMs();
	const accounts = new NativeAccounts(database, new EventLog(database, wall), audit, wall);
	const processes: ChannelProcesses = createChannelProcesses({ database, devices, accounts });
	await world.switchOn(gmail);
	const pluginInstanceId = world.active(gmail)?.pluginInstanceId ?? "";
	const userId = owner(world.native);
	const create = (changes: Changes = {}) => {
		const id = newId();
		const account = {
			...{ id, userId, alias: id.toLowerCase(), mode: "full", status: "active" },
			...{ deletionDeadline: null, historyLimitDays: 30, disclosureVersion: 1 },
			...{ createdAt: wall(), pluginInstanceId, channel: "email" },
			...{ address: "dytest-owner@example.invalid", ...changes },
		} as Account;
		const record = database.write((scope) => accounts.create(scope, account));
		return {
			ref: { accountId: id, generation: record.generation, accountMode: account.mode },
			change: (to: Changes) =>
				database.write((scope) => accounts.replace(scope, { ...account, ...to }, 1)),
		};
	};
	const account = create();
	const entry = (process: SupervisedProcess, changes: object = {}): ChannelProcess => ({
		process,
		...account.ref,
		profile: "gmail-v1",
		credential: newId(),
		changed: async () => undefined,
		...changes,
	});
	return { world, processes, account, create, entry };
}
/** What the supervisor says about a request of this process. */
const from = (process: SupervisedProcess, changes: object = {}): PluginHostRequestContext =>
	({
		pluginId: process.pluginId,
		instanceId: process.instanceId,
		generation: process.generation,
		...changes,
	}) as PluginHostRequestContext;

const refusal = (code: string) => expect.objectContaining({ name: "PluginHostRefusal", code });

describe("the processes that channels start for their accounts", { concurrent: false }, () => {
	it("have the account that the channel named, and no other process has one", async () => {
		const { world, processes, account, entry } = await connected();
		const activation = await world.service.start(gmail.id);
		const [mine, other] = [activation.instance(ulid()), activation.instance(ulid())];
		const changed = vi.fn(async () => undefined);
		const facts = { credential: newId(), appCredential: newId(), refresh: vi.fn(), changed };
		const given = entry(mine, facts);
		processes.add(given);
		expect(processes.processFor(from(mine))).toBe(mine);
		expect(processes.bindingFor(from(mine))).toEqual({
			accountId: account.ref.accountId,
			profile: "gmail-v1",
			accountMode: "full",
			credential: facts.credential,
			appCredential: facts.appCredential,
			refresh: facts.refresh,
		});
		await processes.changed(mine.instanceId);
		expect(changed).toHaveBeenCalledOnce();

		for (const context of [
			from(other),
			from(mine, { instanceId: ulid() }),
			from(mine, { pluginId: slack.id }),
			from(mine, { generation: "2" }),
		]) {
			expect(processes.processFor(context)).toBeUndefined();
			expect(processes.bindingFor(context)).toBeUndefined();
		}
		await processes.changed(other.instanceId);
		expect(changed).toHaveBeenCalledOnce();
	});

	it("are only taken for the account as it is, and once", async () => {
		const { world, processes, account, create, entry } = await connected();
		await world.switchOn(slack);
		const activation = await world.service.start(gmail.id);
		const process = activation.instance(ulid());
		const foreign = (await world.service.start(slack.id)).instance(ulid());
		const { ref } = account;
		const { pluginId, instanceId, generation, epoch, signal } = process;
		const copied = { pluginId, instanceId, generation, epoch, signal, revoked: false };
		const elsewhere = create({ pluginInstanceId: newId() }).ref;
		const paused = create({ status: "paused" }).ref;
		for (const [wrong, code] of [
			[entry(process, { generation: 2 }), "stale"],
			[entry(process, { accountMode: "read_only" }), "stale"],
			[entry(process, { accountId: newId() }), "stale"],
			[entry(process, elsewhere), "stale"],
			[entry(process, paused), "stale"],
			[entry(foreign), "stale"],
			[entry(copied as unknown as SupervisedProcess), "stale"],
			[entry(new Proxy(process, {})), "input"],
			[entry({} as SupervisedProcess), "input"],
			[entry(process, { extra: 1 }), "input"],
			[{ process, ...ref }, "input"],
			[undefined, "input"],
		] as const)
			expect(outcome(() => processes.add(wrong as ChannelProcess))).toEqual({ code });
		expect(processes.processFor(from(process))).toBeUndefined();

		const end = processes.add(entry(process));
		expect(outcome(() => processes.add(entry(process)))).toEqual({ code: "conflict" });
		expect(processes.processFor(from(process))).toBe(process);

		// It may remember this account, so it never gets another one.
		end();
		const second = create().ref;
		expect(outcome(() => processes.add(entry(process, second)))).toEqual({ code: "conflict" });
		processes.add(entry(process));
		expect(processes.processFor(from(process))).toBe(process);
	});

	it("only get an answer to what the channel admits and still waits for", async () => {
		const { world, processes, account, entry } = await connected();
		const process = (await world.service.start(gmail.id)).instance(ulid());
		const read = { method: "GET", url: "https://example.invalid/", headers: [] } as HostFetchParams;
		const save = { ...read, saveAs: "blob" } as HostFetchParams;
		const asked: unknown[][] = [];
		let serving = false;
		const end = processes.add(
			entry(process, {
				admit(...request: unknown[]) {
					asked.push(request);
					if (asked.length > 1) throw new PluginHostRefusal("TOO_LARGE");
				},
				serves: (context: PluginHostRequestContext) => serving && context === mine,
			}),
		);
		const mine = from(process);
		expect(() => processes.admit(read, mine)).toThrow(refusal("DENIED"));
		expect(() => processes.admit(read, mine)).toThrow(refusal("TOO_LARGE"));
		expect(asked).toEqual([
			[read, mine],
			[read, mine],
		]);
		// Without a place to save it to, the channel isn't even asked.
		expect(() => processes.admit(save, mine)).toThrow(refusal("UNSUPPORTED"));
		expect(() => processes.openRaw(mine)).toThrow(refusal("DENIED"));
		expect(asked).toHaveLength(2);
		const unknown = from(process, { instanceId: ulid() });
		expect(() => processes.admit(read, unknown)).toThrow(refusal("DENIED"));
		expect(processes.serves(unknown)).toBe(false);

		// Whether the channel still waits is no question of whose process it is.
		expect(processes.bindingFor(mine)?.accountId).toBe(account.ref.accountId);
		expect(processes.serves(mine)).toBe(false);
		serving = true;
		expect(processes.serves(mine)).toBe(true);
		expect(processes.serves(from(process))).toBe(false);

		end();
		expect(processes.processFor(mine)).toBeUndefined();
		expect(processes.serves(mine)).toBe(false);
	});

	it("only save what the channel's present work asked for", async () => {
		const { world, processes, entry } = await connected();
		const process = (await world.service.start(gmail.id)).instance(ulid());
		const save = { method: "GET", url: "https://example.invalid/", headers: [], saveAs: "blob" };
		const writer = {} as JsonMemberWriter;
		const openRaw = vi.fn(() => writer);
		const end = processes.add(entry(process, { openRaw }));
		const earlier = from(process);
		processes.admit(save as unknown as HostFetchParams, earlier);
		expect(processes.openRaw(earlier)).toBe(writer);
		expect(openRaw).toHaveBeenCalledExactlyOnceWith(earlier);
		expect(processes.serves(earlier)).toBe(true);
		expect(() => processes.openRaw(from(process))).toThrow(refusal("DENIED"));

		end();
		processes.add(entry(process, { openRaw }));
		end();
		expect(processes.bindingFor(earlier)).toBeDefined();
		expect(processes.serves(earlier)).toBe(false);
		expect(() => processes.openRaw(earlier)).toThrow(refusal("DENIED"));
		expect(openRaw).toHaveBeenCalledOnce();
	});

	it.each([
		["the account's mode", { mode: "read_only" }],
		["the account's name", { alias: "dytest-renamed" }],
	] as const)("lose the account for good when %s changes", async (_what, to) => {
		const { world, processes, account, entry } = await connected();
		const process = (await world.service.start(gmail.id)).instance(ulid());
		processes.add(entry(process));
		account.change(to);
		expect(processes.processFor(from(process))).toBeUndefined();
		expect(processes.bindingFor(from(process))).toBeUndefined();
	});

	it("lose it when the plugin is approved anew, switched off or misused, and when they end", async () => {
		const { world, processes, entry } = await connected();
		const started = async () => {
			const process = (await world.service.start(gmail.id)).instance(ulid());
			processes.add(entry(process));
			expect(processes.bindingFor(from(process))).toBeDefined();
			return process;
		};
		const before = await started();
		await world.switchOn(newer, "plugin.upgrade");
		expect(processes.bindingFor(from(before))).toBeUndefined();

		const [ended, dropped] = [await started(), await started()];
		await ended.retire();
		expect(processes.processFor(from(ended))).toBeUndefined();
		processes.drop(slack.id);
		expect(processes.processFor(from(dropped))).toBe(dropped);
		processes.drop(gmail.id);
		expect(processes.processFor(from(dropped))).toBeUndefined();

		const last = await started();
		world.switchOff("quarantine", gmail, 2);
		expect(processes.bindingFor(from(last))).toBeUndefined();
	});
});

import type { Account } from "@draftyak/protocol/entities/account";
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
import type {
	PluginHostRequestContext,
	SupervisedProcess,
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
			ref: {
				accountId: id,
				generation: record.generation,
				pluginInstanceId: account.pluginInstanceId,
				ownerEpoch: devices.currentState().epoch,
				mode: account.mode,
			},
			change: (to: Changes) =>
				database.write((scope) => accounts.replace(scope, { ...account, ...to }, 1)),
		};
	};
	const account = create();
	const entry = (process: SupervisedProcess, changes: object = {}): ChannelProcess => ({
		process,
		account: account.ref,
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
			[entry(process, { account: { ...ref, generation: 2 } }), "stale"],
			[entry(process, { account: { ...ref, mode: "read_only" } }), "stale"],
			[entry(process, { account: { ...ref, ownerEpoch: ref.ownerEpoch + 1 } }), "stale"],
			[entry(process, { account: { ...ref, accountId: newId() } }), "stale"],
			[entry(process, { account: { ...ref, pluginInstanceId: newId() } }), "stale"],
			[entry(process, { account: elsewhere }), "stale"],
			[entry(process, { account: paused }), "stale"],
			[entry(foreign), "stale"],
			[entry(copied as unknown as SupervisedProcess), "stale"],
			[entry(new Proxy(process, {})), "input"],
			[entry({} as SupervisedProcess), "input"],
			[entry(process, { extra: 1 }), "input"],
			[entry(process, { account: { ...ref, extra: 1 } }), "input"],
			[{ process, account: ref }, "input"],
			[undefined, "input"],
		] as const)
			expect(outcome(() => processes.add(wrong as ChannelProcess))).toEqual({ code });
		expect(processes.processFor(from(process))).toBeUndefined();

		processes.add(entry(process));
		expect(outcome(() => processes.add(entry(process)))).toEqual({ code: "conflict" });
		expect(processes.processFor(from(process))).toBe(process);
	});

	it.each([
		["the account's mode", { mode: "read_only" }],
		["the account's name", { alias: "dytest-renamed" }],
	] as const)("lose the account for good when %s changes", async (_what, to) => {
		const { world, processes, account, entry } = await connected();
		const process = (await world.service.start(gmail.id)).instance(ulid());
		processes.add(entry(process));
		account.change(to);
		expect(processes.bindingFor(from(process))).toBeUndefined();
		expect(processes.processFor(from(process))).toBeUndefined();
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

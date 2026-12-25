import { addAbortListener } from "node:events";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import type { ChannelProfile } from "@draftyak/protocol/manifest";
import type { NativeAccounts } from "../../accounts/records.ts";
import type { CredentialRefresh } from "../../credentials/vault.ts";
import type { DeviceRegistry } from "../../identity/devices.ts";
import type { WorkDatabase } from "../../jobs/database.ts";
import { fields } from "../../jobs/values.ts";
import type { JsonMemberWriter } from "../broker/blob/index.ts";
import type { ChannelHostBinding } from "../broker/host-fetch.ts";
import {
	isSupervisedProcess,
	PluginHostRefusal,
	type PluginHostRequestContext,
	type SupervisedProcess,
} from "../supervisor/index.ts";
import { refuseActivation } from "./errors.ts";
import { activePluginInstance, bundledPlugin } from "./instances.ts";

/** A process that a channel started for one connected account. */
export interface ChannelProcess {
	readonly process: SupervisedProcess;
	readonly accountId: string;
	/** The account's stored generation and mode when the channel started the process. */
	readonly generation: number;
	readonly accountMode: AccountMode;
	readonly profile: ChannelProfile;
	/** Vault references of the account's own credentials. */
	readonly credential: string;
	readonly appCredential?: string;
	readonly refresh?: CredentialRefresh;
	/** Takes every read that the broker allows. A PluginHostRefusal is the plugin's answer. */
	readonly admit?: (params: HostFetchParams, context: PluginHostRequestContext) => undefined;
	/** Whether the request may still be answered. Asked again before each step of its answer. */
	readonly serves?: (context: PluginHostRequestContext) => boolean;
	/** Where the hub keeps what a request asks it to save. Without it such a request is refused. */
	readonly openRaw?: (context: PluginHostRequestContext) => JsonMemberWriter;
	/** Syncs the account after the plugin reported a change. */
	readonly changed: () => Promise<void>;
}
/** Which account a plugin's process works for. Nothing that a plugin sends can say so. */
export interface ChannelProcesses {
	/**
	 * Lets the process work for the account until the returned function is called, the process ends,
	 * the account changes in any way or the plugin is switched off or approved anew. Then the channel
	 * starts a process again. A process never works for a second account, as it may remember the first.
	 */
	add(entry: ChannelProcess): () => void;
	/** Ends all entries of a plugin. */
	drop(pluginId: string): void;
	processFor(context: PluginHostRequestContext): SupervisedProcess | undefined;
	/** Asks the channel whether an allowed read may go out, and throws if it may not. */
	admit(params: HostFetchParams, context: PluginHostRequestContext): void;
	/** Whether the channel still waits for the answer. If not, the plugin did nothing wrong. */
	serves(context: PluginHostRequestContext): boolean;
	/** Asks the database each time, as the account and the plugin can change during a request. */
	bindingFor(context: PluginHostRequestContext): ChannelHostBinding | undefined;
	openRaw(context: PluginHostRequestContext): JsonMemberWriter;
	changed(instanceId: string): Promise<void>;
}
export interface ChannelProcessParts {
	readonly database: WorkDatabase;
	readonly devices: DeviceRegistry;
	readonly accounts: NativeAccounts;
}

/** What makes an account a plugin's, as the database has it. */
interface Approved {
	/** The plugin's approved generation. */
	readonly generation: string;
	readonly pluginInstanceId: string;
	readonly epoch: number;
}
interface Entry extends Pick<ChannelProcess, "admit" | "serves" | "openRaw" | "changed"> {
	readonly process: SupervisedProcess;
	readonly pluginId: string;
	readonly approved: Approved;
	readonly accountGeneration: number;
	readonly binding: ChannelHostBinding;
}
const REQUIRED = [
	"process",
	"accountId",
	"generation",
	"accountMode",
	"profile",
	"credential",
	"changed",
];
const OPTIONAL = ["appCredential", "refresh", "admit", "serves", "openRaw"];

export function createChannelProcesses(parts: ChannelProcessParts): ChannelProcesses {
	const { database, devices, accounts } = parts;
	/** By the supervisor's instance id, which one live process has. */
	const entries = new Map<string, Entry>();
	/** The account and mode that a process was started for. */
	const accountOf = new WeakMap<SupervisedProcess, string>();
	/** Which entry took a request. A later one of the same process has nothing to do with it. */
	const takenBy = new WeakMap<PluginHostRequestContext, Entry>();

	/** Undefined once the account isn't the one that the channel named, or isn't the plugin's. */
	const approvedNow = (
		{ accountId, accountMode }: ChannelHostBinding,
		accountGeneration: number,
		pluginId: string,
	): Approved | undefined =>
		database.write((scope) => {
			const sql = database.sql(scope);
			const { ownerUserId, epoch } = devices.state(sql);
			const instance = activePluginInstance(sql, bundledPlugin(pluginId));
			const stored = ownerUserId === null ? undefined : accounts.get(scope, ownerUserId, accountId);
			return instance &&
				stored?.account.status === "active" &&
				stored.generation === accountGeneration &&
				stored.account.mode === accountMode &&
				stored.account.pluginInstanceId === instance.pluginInstanceId
				? {
						generation: String(instance.generation),
						pluginInstanceId: instance.pluginInstanceId,
						epoch,
					}
				: undefined;
		});
	const unchanged = ({ binding, accountGeneration, pluginId, approved }: Entry): boolean => {
		const now = approvedNow(binding, accountGeneration, pluginId);
		return (
			now?.generation === approved.generation &&
			now.pluginInstanceId === approved.pluginInstanceId &&
			now.epoch === approved.epoch
		);
	};
	const entryOf = (context: PluginHostRequestContext): Entry | undefined => {
		const entry = entries.get(context.instanceId);
		return entry?.pluginId === context.pluginId && entry.approved.generation === context.generation
			? entry
			: undefined;
	};
	const currentEntry = (context: PluginHostRequestContext): Entry | undefined => {
		const entry = entryOf(context);
		if (!entry || unchanged(entry)) return entry;
		entries.delete(context.instanceId);
		return undefined;
	};

	return Object.freeze({
		add(raw: ChannelProcess): () => void {
			let entry: ChannelProcess;
			let caller: Pick<SupervisedProcess, "pluginId" | "instanceId">;
			try {
				entry = fields(raw, REQUIRED, OPTIONAL) as unknown as ChannelProcess;
				const { pluginId, instanceId } = entry.process;
				caller = { pluginId, instanceId };
			} catch {
				refuseActivation("input");
			}
			const { process, accountId, generation: accountGeneration, accountMode, ...more } = entry;
			const { profile, credential, appCredential, refresh, ...asked } = more;
			const { pluginId, instanceId } = caller;
			const binding: ChannelHostBinding = Object.freeze({
				...{ accountId, profile, accountMode, credential },
				...(appCredential !== undefined && { appCredential }),
				...(refresh !== undefined && { refresh }),
			});
			const approved =
				approvedNow(binding, accountGeneration, pluginId) ?? refuseActivation("stale");
			const { generation, epoch } = approved;
			if (!isSupervisedProcess(process, { pluginId, generation, epoch: String(epoch) }))
				refuseActivation("stale");
			const works = `${accountMode} ${accountId}`;
			if (entries.has(instanceId) || (accountOf.get(process) ?? works) !== works)
				refuseActivation("conflict");
			accountOf.set(process, works);
			const added: Entry = Object.freeze({
				...{ process, pluginId, approved, accountGeneration, binding },
				...asked,
			});
			entries.set(instanceId, added);
			const end = (): void => {
				if (entries.get(instanceId) === added) entries.delete(instanceId);
				listening[Symbol.dispose]();
			};
			const listening = addAbortListener(process.signal, end);
			return end;
		},
		drop(pluginId: string): void {
			for (const [instanceId, entry] of entries)
				if (entry.pluginId === pluginId) entries.delete(instanceId);
		},
		processFor: (context: PluginHostRequestContext) => currentEntry(context)?.process,
		admit(params: HostFetchParams, context: PluginHostRequestContext): void {
			const entry = entryOf(context);
			if (!entry) throw new PluginHostRefusal("DENIED");
			if (params.saveAs !== undefined && !entry.openRaw) throw new PluginHostRefusal("UNSUPPORTED");
			entry.admit?.(params, context);
			if (entry.serves?.(context) === false) throw new PluginHostRefusal("DENIED");
			takenBy.set(context, entry);
		},
		serves(context: PluginHostRequestContext): boolean {
			const entry = entryOf(context);
			return (
				entry !== undefined &&
				(takenBy.get(context) ?? entry) === entry &&
				entry.serves?.(context) !== false
			);
		},
		bindingFor: (context: PluginHostRequestContext) => currentEntry(context)?.binding,
		openRaw(context: PluginHostRequestContext): JsonMemberWriter {
			const entry = entryOf(context);
			if (!entry?.openRaw || takenBy.get(context) !== entry) throw new PluginHostRefusal("DENIED");
			return entry.openRaw(context);
		},
		async changed(instanceId: string): Promise<void> {
			await entries.get(instanceId)?.changed();
		},
	});
}

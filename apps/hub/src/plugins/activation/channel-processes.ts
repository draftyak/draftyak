import { addAbortListener } from "node:events";
import type { ChannelProfile } from "@draftyak/protocol/manifest";
import type { NativeAccounts } from "../../accounts/records.ts";
import type { CredentialRefresh } from "../../credentials/vault.ts";
import type { DeviceRegistry } from "../../identity/devices.ts";
import type { WorkDatabase } from "../../jobs/database.ts";
import { fields } from "../../jobs/values.ts";
import type { MetadataAccountRef } from "../../sync/account-ref.ts";
import type { ChannelHostBinding } from "../broker/host-fetch.ts";
import {
	isSupervisedProcess,
	type PluginHostRequestContext,
	type SupervisedProcess,
} from "../supervisor/index.ts";
import { refuseActivation } from "./errors.ts";
import { activePluginInstance, bundledPlugin } from "./instances.ts";

/** A process that a channel started for one connected account. */
export interface ChannelProcess {
	readonly process: SupervisedProcess;
	/** The account as it was when the channel started the process. */
	readonly account: MetadataAccountRef;
	readonly profile: ChannelProfile;
	/** Vault references of the account's own credentials. */
	readonly credential: string;
	readonly appCredential?: string;
	readonly refresh?: CredentialRefresh;
	/** Syncs the account after the plugin reported a change. */
	readonly changed: () => Promise<void>;
}
/** Which account a plugin's process works for. Nothing that a plugin sends can say so. */
export interface ChannelProcesses {
	/**
	 * Lets the process work for the account until the process ends, the account changes in any way or
	 * the plugin is switched off or approved anew. Then the channel starts a process again.
	 */
	add(entry: ChannelProcess): void;
	/** Ends all entries of a plugin. */
	drop(pluginId: string): void;
	processFor(context: PluginHostRequestContext): SupervisedProcess | undefined;
	/** Asks the database each time, as the account and the plugin can change during a request. */
	bindingFor(context: PluginHostRequestContext): ChannelHostBinding | undefined;
	changed(instanceId: string): Promise<void>;
}
export interface ChannelProcessParts {
	readonly database: WorkDatabase;
	readonly devices: DeviceRegistry;
	readonly accounts: NativeAccounts;
}

interface Entry {
	readonly process: SupervisedProcess;
	readonly pluginId: string;
	readonly generation: string;
	readonly account: MetadataAccountRef;
	readonly binding: ChannelHostBinding;
	readonly changed: () => Promise<void>;
}
const REQUIRED = ["process", "account", "profile", "credential", "changed"];
const ACCOUNT = ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"];

export function createChannelProcesses(parts: ChannelProcessParts): ChannelProcesses {
	const { database, devices, accounts } = parts;
	/** By the supervisor's instance id, which one live process has. */
	const entries = new Map<string, Entry>();

	/** The approved generation of the account's plugin, if the account is still the same. */
	const approved = (account: MetadataAccountRef, pluginId: string): string | undefined =>
		database.write((scope) => {
			const sql = database.sql(scope);
			const { ownerUserId, epoch } = devices.state(sql);
			const instance = activePluginInstance(sql, bundledPlugin(pluginId));
			const stored =
				ownerUserId === null ? undefined : accounts.get(scope, ownerUserId, account.accountId);
			return stored?.account.status === "active" &&
				stored.generation === account.generation &&
				stored.account.mode === account.mode &&
				stored.account.pluginInstanceId === account.pluginInstanceId &&
				instance?.pluginInstanceId === account.pluginInstanceId &&
				epoch === account.ownerEpoch
				? String(instance.generation)
				: undefined;
		});
	const entryOf = (context: PluginHostRequestContext): Entry | undefined => {
		const entry = entries.get(context.instanceId);
		return entry?.pluginId === context.pluginId && entry.generation === context.generation
			? entry
			: undefined;
	};

	return Object.freeze({
		add(raw: ChannelProcess): void {
			let entry: ChannelProcess;
			let account: MetadataAccountRef;
			let caller: Pick<SupervisedProcess, "pluginId" | "instanceId">;
			try {
				entry = fields(raw, REQUIRED, ["appCredential", "refresh"]) as unknown as ChannelProcess;
				account = Object.freeze(fields(entry.account, ACCOUNT)) as unknown as MetadataAccountRef;
				const { pluginId, instanceId } = entry.process;
				caller = { pluginId, instanceId };
			} catch {
				refuseActivation("input");
			}
			const { process, profile, credential, appCredential, refresh, changed } = entry;
			const { pluginId, instanceId } = caller;
			const generation = approved(account, pluginId) ?? refuseActivation("stale");
			const expected = { pluginId, generation, epoch: String(account.ownerEpoch) };
			if (!isSupervisedProcess(process, expected)) refuseActivation("stale");
			if (entries.has(instanceId)) refuseActivation("conflict");
			const binding: ChannelHostBinding = Object.freeze({
				accountId: account.accountId,
				profile,
				accountMode: account.mode,
				credential,
				...(appCredential !== undefined && { appCredential }),
				...(refresh !== undefined && { refresh }),
			});
			const added = Object.freeze({ process, pluginId, generation, account, binding, changed });
			entries.set(instanceId, added);
			addAbortListener(process.signal, () => {
				if (entries.get(instanceId) === added) entries.delete(instanceId);
			});
		},
		drop(pluginId: string): void {
			for (const [instanceId, entry] of entries)
				if (entry.pluginId === pluginId) entries.delete(instanceId);
		},
		processFor: (context: PluginHostRequestContext) => entryOf(context)?.process,
		bindingFor(context: PluginHostRequestContext): ChannelHostBinding | undefined {
			const entry = entryOf(context);
			if (!entry) return undefined;
			if (approved(entry.account, entry.pluginId) === entry.generation) return entry.binding;
			entries.delete(context.instanceId);
			return undefined;
		},
		async changed(instanceId: string): Promise<void> {
			await entries.get(instanceId)?.changed();
		},
	});
}

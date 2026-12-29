import type { ReactElement, ReactNode } from "react";
import { Codes, Fact, ReviewAction } from "./DesktopParts.tsx";
import type { DesktopSnapshot } from "./desktop-controller.ts";
import {
	BUILT_IN_PLUGIN_IDS,
	BUILT_IN_PLUGINS,
	type BuiltInPluginId,
	type EgressAccess,
	type PluginList,
	type PluginRecord,
	type PluginState,
} from "./desktop-records.ts";

export interface PluginsScreenProps {
	readonly snapshot: DesktopSnapshot;
	readonly list: PluginList;
}

const STATES: Readonly<Record<PluginState, string>> = {
	available: "Not installed.",
	staged: "Installed, not turned on.",
	enabled: "On.",
	disabled: "Turned off.",
	quarantined: "Blocked by the hub.",
};
const APPROVE_AGAIN = "Approve it again: this hub was restored from a backup.";
const TRUST: Readonly<Record<PluginRecord["trust"], string>> = {
	"first-party": "First-party, shipped with this app",
};
const ISOLATIONS: Readonly<Record<PluginRecord["isolation"], string>> = {
	standard: "Standard: its own process and files, and the network only through the hub",
};
const ACCESS: Readonly<Record<EgressAccess, string>> = {
	read: "Read",
	organize: "Organize",
	send: "Send",
};
/** What an empty host list means for each kind of plugin. */
const NO_HOSTS: Readonly<Record<PluginRecord["kind"], string>> = {
	channel: "None",
	"ai-provider": "Only the one its provider connection names",
};

/** The access list names only rights over a mailbox or workspace, so a provider's is empty. */
function allowedThere({ kind, egress }: PluginRecord): string {
	const allowed = egress.access.map((access) => ACCESS[access]);
	if (kind === "ai-provider") allowed.unshift("Send conversation text and read the answers");
	return allowed.join(", ") || "Nothing";
}

/** No record like the others: the browser build refuses a "node" key as a Node import. */
function runtimeName(runtime: PluginRecord["runtime"]): string {
	switch (runtime) {
		case "node":
			return "Node.js";
	}
}

function reviewLabel(label: string, { state, version, candidate }: PluginRecord): ReactNode {
	if (candidate !== null && candidate.version !== version)
		return `Review the update of ${label} to ${candidate.version}`;
	return state === "disabled" || state === "quarantined"
		? `Review turning ${label} on again`
		: `Review the installation of ${label}`;
}

function PluginRow({
	pluginId,
	plugin,
	snapshot,
}: {
	readonly pluginId: BuiltInPluginId;
	readonly plugin: PluginRecord | undefined;
	readonly snapshot: DesktopSnapshot;
}): ReactElement {
	const { label } = BUILT_IN_PLUGINS[pluginId];
	if (plugin === undefined) {
		return (
			<li>
				<h3>{label}</h3>
				<p>The hub does not report this plugin.</p>
			</li>
		);
	}
	const { candidate, dataClasses, digests, egress, restored, state, version } = plugin;
	return (
		<li>
			<h3>{label}</h3>
			<p>{restored && candidate !== null ? APPROVE_AGAIN : STATES[state]}</p>
			<dl>
				<Fact term="Version">{version}</Fact>
				<Fact term="Trust">{TRUST[plugin.trust]}</Fact>
				<Fact term="Runtime">{runtimeName(plugin.runtime)}</Fact>
				<Fact term="Isolation">{ISOLATIONS[plugin.isolation]}</Fact>
				<Fact term="Data it handles">
					<Codes values={dataClasses} />
				</Fact>
				<Fact term="Network profile">
					<code>{egress.profile}</code>
				</Fact>
				<Fact term="Hosts it may reach">
					{egress.hosts.length === 0 ? NO_HOSTS[plugin.kind] : <Codes values={egress.hosts} />}
				</Fact>
				<Fact term="May do there">{allowedThere(plugin)}</Fact>
			</dl>
			<details>
				<summary>Hashes</summary>
				<dl>
					<Fact term="Package">
						<code>{digests.package}</code>
					</Fact>
					<Fact term="Manifest SHA-256">
						<code>{digests.manifest}</code>
					</Fact>
					<Fact term="Network rules SHA-256">
						<code>{digests.egress}</code>
					</Fact>
					<Fact term="Send template SHA-256">
						{digests.send === null ? "None: it has no send template" : <code>{digests.send}</code>}
					</Fact>
					<Fact term="Declared functions SHA-256">
						{digests.surface === null ? "Not reported" : <code>{digests.surface}</code>}
					</Fact>
				</dl>
			</details>
			<ReviewAction snapshot={snapshot} rowId={plugin.id}>
				{reviewLabel(label, plugin)}
			</ReviewAction>
		</li>
	);
}

/** The plugins this app ships, always all of them and in one order. */
export function PluginsScreen({ snapshot, list }: PluginsScreenProps): ReactElement {
	return (
		<ul className="desktop-screens__rows">
			{BUILT_IN_PLUGIN_IDS.map((pluginId) => (
				<PluginRow
					key={pluginId}
					pluginId={pluginId}
					plugin={list.plugins.find((plugin) => plugin.pluginId === pluginId)}
					snapshot={snapshot}
				/>
			))}
		</ul>
	);
}

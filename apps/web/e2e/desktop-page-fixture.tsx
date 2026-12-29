import { createDesktopPage } from "../src/desktop/create-desktop-page.tsx";
import type { DesktopOperation, ShellState } from "../src/desktop/desktop-bridge.ts";
import type { BackupState } from "../src/recovery/backup-port.ts";
import {
	auditEvent,
	auditPage,
	device,
	devicePage,
	fakeBridge,
	mail,
	mailbox,
	plugin,
	pluginList,
	reply,
	scheduling,
	settings,
	status,
} from "../test/desktop/desktop-fixtures.ts";
import { fakeShell, shellState } from "../test/desktop/shell-fixture.ts";
import { send, page as sendsPage } from "../test/desktop-scheduling/sends-fixture.ts";
import { backupState, fakeBackups } from "../test/recovery/backup-fixture.ts";
import "../src/desktop/page.css";

export interface ScriptedDesktop {
	/** What the page asked the hub for, and what it asked the app itself for. */
	readonly operations: readonly string[];
	readonly commands: readonly string[];
	readonly openStreams: number;
	readonly closes: number;
	/** The native side changes its state and says so. */
	change(changes: Partial<ShellState>): void;
	/** The same for the state of its backups. */
	changeBackup(changes: Partial<BackupState>): void;
	refuse(command: "openSetup" | "retry" | "selectMode", code: string): void;
	/** Without a connection every request fails, and the event stream ends. */
	setConnected(connected: boolean): void;
	stopServing(operation: DesktopOperation): void;
	sendEvent(): void;
	close(): Promise<void>;
}
declare global {
	interface Window {
		readonly desktopForTest: ScriptedDesktop;
		/** The state that the page finds when it starts. */
		readonly firstStateForTest?: Partial<ShellState>;
	}
}

let connected = true;
let cursor = 0;
const missing = new Set<DesktopOperation>();
const answers: Partial<Record<DesktopOperation, unknown>> = {
	status,
	scheduling,
	pageDevices: devicePage([device(1), device(2)]),
	listPlugins: pluginList(plugin()),
	pageAudit: auditPage([auditEvent(9)]),
	getOwnerSettings: settings,
	pageAccounts: {
		accounts: [{ account: mailbox, generation: 1, signInNeeded: null }],
		nextId: null,
	},
	getSchedulingNotice: { acknowledgedAt: 1 },
	pageScheduledSends: sendsPage([send(1, { notBefore: Date.parse("2036-01-07T15:00:00Z") })]),
	...mail,
};
const shell = fakeShell(shellState(window.firstStateForTest));
const { refuse, selectMode } = shell;
let choiceRefused = false;
shell.refuse = (command, code) => {
	choiceRefused ||= command === "selectMode";
	refuse(command, code);
};
shell.selectMode = (mode) => {
	if (!choiceRefused)
		shell.now = shellState({ ...shell.now, mode, hub: mode === "hub" ? "starting" : "off" });
	choiceRefused = false;
	return selectMode(mode);
};
const unreachable = () =>
	Object.assign(new Error("DYTEST private native failure"), { code: "HUB_UNREACHABLE" });
const bridge = fakeBridge(({ operation }) => {
	if (!connected) throw unreachable();
	return missing.has(operation) ? reply({ code: "NOT_FOUND" }, 404) : reply(answers[operation]);
});
const { subscribe } = bridge;
bridge.subscribe = (after, signal, receive) => {
	if (!connected) return Promise.reject(unreachable());
	const stream = subscribe(after, signal, receive);
	bridge.streams.at(-1)?.send({ type: "ready", cursor: `DYTEST-${cursor}` });
	return stream;
};
const ended = new WeakSet<object>();
const live = () => bridge.streams.filter((stream) => !stream.signal.aborted && !ended.has(stream));

const root = document.getElementById("root");
if (root === null) throw new Error("DYTEST missing application root");
const backup = fakeBackups(backupState({ last: null }));
const page = createDesktopPage(root, { shell, bridge, backup });

const scripted: ScriptedDesktop = {
	get operations() {
		return bridge.calls.map(({ call }) => call.operation);
	},
	get commands() {
		return [...shell.asked, ...shell.chosen];
	},
	get openStreams() {
		return live().length;
	},
	get closes() {
		return bridge.closes;
	},
	change(changes) {
		shell.now = shellState({ ...shell.now, ...changes });
		shell.announce();
	},
	changeBackup(changes) {
		backup.now = backupState({ ...backup.now, ...changes });
		backup.announce();
	},
	refuse: shell.refuse,
	setConnected(next) {
		connected = next;
		if (next) return;
		for (const stream of live()) {
			ended.add(stream);
			stream.end();
		}
	},
	stopServing(operation) {
		missing.add(operation);
	},
	sendEvent() {
		cursor++;
		for (const { send } of live())
			send({
				type: "event",
				cursor: `DYTEST-${cursor}`,
				kind: "account.changed",
				ids: [mailbox.id],
			});
	},
	close: page.close,
};
Object.defineProperty(window, "desktopForTest", { value: scripted });

import { createDesktopPage } from "../src/desktop/create-desktop-page.tsx";
import type {
	DesktopCall,
	DesktopOperation,
	DesktopReply,
	DesktopReview,
	ShellState,
} from "../src/desktop/desktop-bridge.ts";
import type { BackupState } from "../src/recovery/backup-port.ts";
import { type SendState, scriptedMail } from "../test/app/scripted-mail.ts";
import {
	auditEvent,
	auditPage,
	device,
	devicePage,
	fakeBridge,
	id,
	mailbox,
	plugin,
	pluginList,
	reply,
	scheduling,
	settings,
	status,
	mail as stillMail,
} from "../test/desktop/desktop-fixtures.ts";
import { fakeShell, shellState } from "../test/desktop/shell-fixture.ts";
import { send, page as sendsPage } from "../test/desktop-scheduling/sends-fixture.ts";
import { backupState, fakeBackups } from "../test/recovery/backup-fixture.ts";
import "../src/desktop/page.css";

export interface ScriptedDesktop {
	/** What the page asked the hub for, and what it asked the app itself for. */
	readonly operations: readonly string[];
	readonly commands: readonly string[];
	/** What the page asked the trusted window to show. */
	readonly reviews: readonly DesktopReview[];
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
	/** The answer to every call for the trusted window from now on, or null to keep them waiting. */
	setReview(answer: string | null): void;
	/** The owner's decision in the trusted window, or what the hub does later. It says so, unless told not to. */
	putSend(conversation: number, state: SendState, told?: boolean): void;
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
/** The hub's clock is an hour ahead of this computer's. */
const mail = scriptedMail(() => Date.now() + 3_600_000);
/** The browser's tests ask the same hub by its addresses. The app passes on these names alone. */
const MAIL: Partial<Record<DesktopOperation, (id: string | null) => string>> = {
	pageConversations: (of) => `GET conversations?accountId=${of}`,
	pageMessages: (of) => `GET conversations/${of}/messages`,
	getMessageBody: (of) => `GET messages/${of}/body`,
	listConversationDrafts: (of) => `GET drafts?conversationId=${of}`,
	getCurrentDraft: (of) => `GET drafts/${of}`,
	saveDraftRevision: (of) => `POST drafts/${of}/revisions`,
	requestDraftSend: (of) => `POST drafts/${of}/send-requests`,
	pageOutboxItems: (of) => `GET outbox?accountId=${of}`,
	getOutboxItem: (of) => `GET outbox/${of}`,
	cancelOutboxItem: (of) => `POST scheduling/outbox/${of}/cancel`,
	pageScheduledSends: () => "GET scheduling/outbox",
};
/** The mail of the second account never changes. */
const STILL = new Set<string | null>([mailbox.id, id(71), id(80), id(90)]);
const otherSend = send(1, { notBefore: Date.parse("2036-01-07T15:00:00Z") });
const answers: Partial<Record<DesktopOperation, unknown>> = {
	status,
	scheduling,
	pageDevices: devicePage([device(1), device(2)]),
	listPlugins: pluginList(plugin()),
	pageAudit: auditPage([auditEvent(9)]),
	getOwnerSettings: settings,
	pageAccounts: {
		accounts: [
			{
				account: { ...mailbox, id: id(1), alias: "first" },
				generation: 1,
				signInNeeded: null,
			},
			{ account: mailbox, generation: 1, signInNeeded: null },
		],
		nextId: null,
	},
	getSchedulingNotice: { acknowledgedAt: 1 },
	...stillMail,
};
async function answer({ operation, id: of, body }: DesktopCall): Promise<DesktopReply> {
	const asked = STILL.has(of) ? undefined : MAIL[operation]?.(of);
	const [method, path] = asked?.split(" ") ?? [];
	if (method === undefined) return reply(answers[operation]);
	const url = `https://dytest-hub.invalid/api/v1/${path}`;
	const value = await mail.answer(new Request(url, { method, body: body as BodyInit | null }));
	const changed =
		operation === "requestDraftSend"
			? (value as { readonly item?: { readonly id: string } }).item?.id
			: operation === "cancelOutboxItem"
				? of
				: null;
	// The hub's event comes after its answer here.
	if (changed != null) setTimeout(() => tell("outbox.changed", [changed]));
	if (operation === "pageScheduledSends") {
		const page = value as ReturnType<typeof sendsPage>;
		return reply(sendsPage([...page.sends, otherSend]));
	}
	return value === undefined ? reply({ code: "NOT_FOUND" }, 404) : reply(value);
}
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
const bridge = fakeBridge((call) => {
	if (!connected) throw unreachable();
	return missing.has(call.operation) ? reply({ code: "NOT_FOUND" }, 404) : answer(call);
});
let review = Promise.withResolvers<string>();
review.resolve("opened");
bridge.review = () => review.promise;
const { subscribe } = bridge;
bridge.subscribe = (after, signal, receive) => {
	if (!connected) return Promise.reject(unreachable());
	const stream = subscribe(after, signal, receive);
	bridge.streams.at(-1)?.send({ type: "ready", cursor: `DYTEST-${cursor}` });
	return stream;
};
const ended = new WeakSet<object>();
const live = () => bridge.streams.filter((stream) => !stream.signal.aborted && !ended.has(stream));
function tell(kind: string, ids: readonly string[]): void {
	cursor++;
	for (const { send } of live()) send({ type: "event", cursor: `DYTEST-${cursor}`, kind, ids });
}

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
	get reviews() {
		return bridge.reviews;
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
	sendEvent: () => tell("account.changed", [mailbox.id]),
	setReview(next) {
		if (next !== null) review.resolve(next);
		review = Promise.withResolvers();
		if (next !== null) review.resolve(next);
	},
	putSend(conversation, state, told = true) {
		const changed = mail.putSend(conversation, state);
		if (told) tell("outbox.changed", [changed]);
	},
	close: page.close,
};
Object.defineProperty(window, "desktopForTest", { value: scripted });

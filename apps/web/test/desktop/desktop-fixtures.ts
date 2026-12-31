import { createApiClient } from "@draftyak/client";
import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { Account, ChatAccount, EmailAccount } from "@draftyak/protocol/entities/account";
import type { AuditEvent } from "@draftyak/protocol/entities/audit";
import type { Conversation } from "@draftyak/protocol/entities/conversation";
import type { Message } from "@draftyak/protocol/entities/message";
import type { OwnerSettings } from "@draftyak/protocol/entities/settings";
import type { MessageBody } from "@draftyak/protocol/inbox-api";
import type {
	DesktopBridge,
	DesktopCall,
	DesktopOperation,
	DesktopReply,
	DesktopReview,
} from "../../src/desktop/desktop-bridge.ts";
import {
	createDesktopController,
	type DesktopController,
} from "../../src/desktop/desktop-controller.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
} from "../../src/desktop/desktop-platform.ts";
import type {
	AuditPage,
	DevicePage,
	DeviceRecord,
	PluginList,
	PluginRecord,
} from "../../src/desktop/desktop-records.ts";
import type {
	AccountPage,
	GmailFlowStatus,
	MailboxPage,
	MailboxRecord,
} from "../../src/gmail-connection/gmail-records.ts";

export const id = (value: number): string => String(value).padStart(26, "0");
export const digest = (value: number): string => value.toString(16).padStart(64, "0");
export const THIS_DEVICE: string = id(1);

export const status: DeviceStatus = {
	deviceId: THIS_DEVICE,
	epoch: 4,
	confirmed: true,
	capabilities: ["read", "draft", "organize", "approve", "admin"],
	testUpstreams: false,
};
export const scheduling = { mode: "sidecar", scheduler: "running", syncPaused: false } as const;
export const settings: OwnerSettings = {
	zone: "America/Chicago",
	workingHours: { days: ["mon"], start: "09:00", end: "17:00" },
};

export function device(value: number, changes: Partial<DeviceRecord> = {}): DeviceRecord {
	return {
		id: id(value),
		name: `dytest-desktop-${value}`,
		keyClass: "keyring",
		capabilities: ["read", "draft", "organize", "approve", "admin"],
		confirmedEpoch: 4,
		revoked: false,
		pairedAt: 1_750_000_000_000 + value,
		spkiSha256: digest(value),
		approvalKey: `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${"A".repeat(86)}`,
		...changes,
	};
}
export function devicePage(
	devices: readonly DeviceRecord[],
	nextId: string | null = null,
): DevicePage {
	return { epoch: 4, devices, nextId };
}

export function plugin(changes: Partial<PluginRecord> = {}): PluginRecord {
	return {
		id: id(40),
		pluginId: "channel-gmail",
		kind: "channel",
		versionId: id(41),
		version: "1.2.3",
		state: "staged",
		trust: "first-party",
		runtime: "node",
		isolation: "standard",
		dataClasses: ["gmail.metadata", "gmail.content"],
		egress: {
			profile: "gmail-v1",
			hosts: ["gmail.example.test", "www.example.test"],
			access: ["read", "organize", "send"],
		},
		digests: {
			package: `sha512-${"A".repeat(86)}==`,
			manifest: digest(10),
			egress: digest(11),
			send: digest(12),
			surface: null,
		},
		candidate: null,
		...changes,
	};
}
export const pluginList = (...plugins: readonly PluginRecord[]): PluginList => ({ plugins });

export function auditEvent(value: number, changes: Partial<AuditEvent> = {}): AuditEvent {
	return {
		id: id(value),
		at: 1_750_000_000_000 + value,
		action: "pin.failed",
		actor: { kind: "device", id: THIS_DEVICE },
		refs: { device: id(2) },
		...changes,
	};
}
export function auditPage(events: readonly AuditEvent[], nextId: string | null = null): AuditPage {
	return { events, nextId };
}

export const inboxMailbox: Account = {
	id: id(7),
	userId: id(8),
	alias: "dytest",
	channel: "email",
	mode: "full",
	status: "active",
	deletionDeadline: null,
	historyLimitDays: 30,
	disclosureVersion: 1,
	createdAt: 1,
	pluginInstanceId: id(9),
	address: "dytest-owner@example.invalid",
};
const untrusted = (text: string) => ({ untrusted: true, text }) as const;
/** Conversations and messages carry their number as their time, so this is the page after one. */
export const cursor = (value: number): string => `${value}.${id(value)}`;
export function conversation(value: number): Conversation {
	return {
		channel: "email",
		id: id(value),
		accountId: inboxMailbox.id,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: value,
		threadId: `dytest-thread-${value}`,
		subject: untrusted(`DYTEST subject ${value}`),
		labelIds: [],
	};
}
export function message(value: number, conversationNumber: number): Message {
	return {
		channel: "email",
		id: id(value),
		accountId: inboxMailbox.id,
		conversationId: id(conversationNumber),
		direction: "inbound",
		sentAt: value,
		provenance: { via: "plugin", sourceId: inboxMailbox.pluginInstanceId, receivedAt: value },
		providerRef: { messageId: `dytest-message-${value}`, threadId: "dytest-thread" },
		from: [{ address: untrusted(`dytest-sender-${value}@example.invalid`), name: null }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: untrusted("DYTEST subject"),
		snippet: untrusted("DYTEST snippet"),
		labelIds: [],
		dmarc: "none",
		attachments: [],
	};
}
export function messageBody(value: number, conversationNumber: number): MessageBody {
	return {
		messageId: id(value),
		conversationId: id(conversationNumber),
		accountId: inboxMailbox.id,
		body: {
			text: `DYTEST body ${value}`,
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [],
	};
}

export function mailbox(value: number, changes: Partial<EmailAccount> = {}): EmailAccount {
	return {
		channel: "email",
		id: id(value),
		userId: id(8),
		alias: `dytest-${value}`,
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1_750_000_000_000 + value,
		pluginInstanceId: id(9),
		address: `dytest-${value}@example.invalid`,
		...changes,
	};
}
export function accountPage(
	accounts: readonly (EmailAccount | ChatAccount)[],
	nextId: string | null = null,
): AccountPage {
	return { accounts: accounts.map((account) => ({ account, generation: 1 })), nextId };
}
/** What the hub says of a mailbox's mail: that it is up to date, unless a test changes it. */
export function mailRecord(value: number, changes: Partial<MailboxRecord> = {}): MailboxRecord {
	return { accountId: id(value), generation: 1, syncedAt: Date.now(), stopCode: null, ...changes };
}
export function mailboxPage(
	mailboxes: readonly MailboxRecord[],
	nextId: string | null = null,
): MailboxPage {
	return { mailboxes, nextId };
}
/** A new mailbox's sign-in that has just started. */
export function gmailFlow(changes: Partial<GmailFlowStatus> = {}): GmailFlowStatus {
	return {
		id: id(60),
		phase: "awaiting-client",
		accountId: id(61),
		reconnect: false,
		alias: "gmail-1",
		mode: "full",
		historyLimitDays: 30,
		disclosureVersion: 1,
		clientId: null,
		address: null,
		createdAt: 1_750_000_100_000,
		expiresAt: 1_750_000_700_000,
		remainingMs: 600_000,
		reason: null,
		cleanup: "none",
		...changes,
	};
}

export function reply(value: unknown, code = 200): DesktopReply {
	return { status: code, body: new TextEncoder().encode(JSON.stringify(value)) };
}

export interface NativeCall {
	readonly call: DesktopCall;
	readonly signal: AbortSignal;
}
export interface NativeStream {
	readonly after: string | null;
	readonly signal: AbortSignal;
	readonly send: (frame: unknown) => void;
	readonly end: () => void;
}
/** Stands in for the native app: it records what the page asked for and answers from a table. */
export interface FakeBridge extends DesktopBridge {
	readonly calls: NativeCall[];
	readonly reviews: DesktopReview[];
	readonly streams: NativeStream[];
	closes: number;
	answer: (call: DesktopCall, signal: AbortSignal) => DesktopReply | Promise<DesktopReply>;
	review: (review: DesktopReview, signal: AbortSignal) => string | Promise<string>;
}
export function fakeBridge(
	answer: FakeBridge["answer"] = () => reply({ code: "UNAVAILABLE" }, 503),
): FakeBridge {
	const bridge: FakeBridge = {
		calls: [],
		reviews: [],
		streams: [],
		closes: 0,
		answer,
		review: () => "opened",
		async request(call, signal) {
			bridge.calls.push({ call, signal });
			return bridge.answer(call, signal);
		},
		subscribe(after, signal, receive) {
			return new Promise<void>((resolve) => {
				bridge.streams.push({
					after,
					signal,
					send: (frame) => receive(typeof frame === "string" ? frame : JSON.stringify(frame)),
					end: resolve,
				});
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		},
		async openReview(review, signal) {
			bridge.reviews.push(review);
			return bridge.review(review, signal);
		},
		async close() {
			bridge.closes += 1;
		},
	};
	return bridge;
}

export interface DesktopFixture {
	/** Each operation's answer: a value, an HTTP status for a refusal, or undefined for no answer. */
	readonly answers: Partial<Record<DesktopOperation, unknown>>;
	readonly bridge: FakeBridge;
	readonly platform: DesktopPlatform;
	readonly controller: DesktopController;
	/** Operations asked since the last call. */
	readonly asked: () => readonly string[];
	/** Holds an operation's answers until the returned function runs. */
	readonly hold: (operation: DesktopOperation) => () => void;
}
const REFUSALS: Readonly<Record<number, string>> = {
	400: "INVALID_REQUEST",
	403: "FORBIDDEN",
	404: "NOT_FOUND",
};
const opened: DesktopFixture[] = [];
/** The real controller, platform and typed client over a scripted native bridge. */
export function desktopFixture(): DesktopFixture {
	const answers: DesktopFixture["answers"] = {
		status,
		scheduling,
		pageDevices: devicePage([device(1), device(2)]),
		pageAccounts: accountPage([mailbox(50)]),
		pageMailboxes: mailboxPage([mailRecord(50)]),
		getGmailFlow: 404,
		listPlugins: pluginList(plugin()),
		pageAudit: auditPage([auditEvent(9)]),
		getOwnerSettings: settings,
	};
	const bridge = fakeBridge(({ operation }) => {
		const answer = answers[operation];
		if (answer === undefined) throw new Error("DYTEST-private native failure");
		return typeof answer === "number"
			? reply({ code: REFUSALS[answer] ?? "UNAVAILABLE" }, answer)
			: reply(answer);
	});
	const platform = createDesktopPlatform(bridge);
	const client = createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
	const controller = createDesktopController({
		hub: platform,
		// jsdom's addEventListener refuses Node's signals, so its tests call the client without one.
		settings:
			typeof document === "undefined"
				? client
				: {
						getOwnerSettings: () => client.getOwnerSettings(),
						putOwnerSettings: (value) => client.putOwnerSettings(value),
					},
	});
	let seen = 0;
	const fixture: DesktopFixture = {
		answers,
		bridge,
		platform,
		controller,
		asked() {
			const asked = bridge.calls.slice(seen).map(({ call }) => call.operation);
			seen = bridge.calls.length;
			return asked;
		},
		hold(operation) {
			const held = Promise.withResolvers<void>();
			const answer = bridge.answer;
			bridge.answer = async (call, signal) => {
				if (call.operation === operation) await held.promise;
				return answer(call, signal);
			};
			return held.resolve;
		},
	};
	opened.push(fixture);
	return fixture;
}
export async function closeDesktopFixtures(): Promise<void> {
	for (const { controller, platform } of opened.splice(0)) {
		await controller.close();
		await platform.close();
	}
}
export function without(...lost: readonly string[]): DeviceStatus {
	return {
		...status,
		capabilities: status.capabilities.filter((capability) => !lost.includes(capability)),
	};
}

import "../src/app/jitless-schemas.ts";
import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { createRoot } from "react-dom/client";
import { DesktopScreens } from "../src/desktop/DesktopScreens.tsx";
import type { DesktopBridge, DesktopCall, DesktopReply } from "../src/desktop/desktop-bridge.ts";
import { createDesktopController } from "../src/desktop/desktop-controller.ts";
import { createDesktopPlatform } from "../src/desktop/desktop-platform.ts";
import type {
	AccountPage,
	GmailFlowStatus,
	MailboxPage,
} from "../src/gmail-connection/gmail-records.ts";
import { createEventSession } from "../src/platform/event-session.ts";
import "./fixture.css";

export interface AccountsFixture {
	/** The hub's sign-in moves on. Only a connection leads to an event, so the page has to ask. */
	move(changes: Partial<GmailFlowStatus>): void;
	/** How the hub answers from now on. */
	answer(how: "well" | "locked" | "lost" | "wrong"): void;
	/** Operations asked for, and what a start sent. */
	readonly asked: readonly string[];
	readonly starts: readonly unknown[];
	readonly reviews: readonly string[];
}
declare global {
	interface Window {
		readonly accounts: AccountsFixture;
	}
}

const id = (value: number): string => String(value).padStart(26, "0");
const STATUS: DeviceStatus = {
	deviceId: id(1),
	epoch: 1,
	confirmed: true,
	capabilities: ["read", "draft", "organize", "approve", "admin"],
	testUpstreams: false,
};
let page: AccountPage = {
	accounts: [
		{ alias: "dytest-work", mode: "full", status: "active", deletionDeadline: null } as const,
		{
			alias: "dytest-archive",
			mode: "read_only",
			status: "credential_lost",
			deletionDeadline: Date.UTC(2030, 0, 31, 9),
		} as const,
	].map((changes, at) => ({
		account: {
			channel: "email",
			id: id(50 + at),
			userId: id(8),
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: Date.UTC(2030, 0, 2, 9),
			pluginInstanceId: id(9),
			address: `${changes.alias}@example.invalid`,
			...changes,
		},
		generation: 1,
	})),
	nextId: null,
};

let how: Parameters<AccountsFixture["answer"]>[0] = "well";
let flow: GmailFlowStatus | undefined;
let events = 0;
let hear: ((frame: string) => void) | undefined;
const asked: string[] = [];
const starts: unknown[] = [];
const reviews: string[] = [];

const reply = (value: unknown, status = 200): DesktopReply => ({
	status,
	body: new TextEncoder().encode(JSON.stringify(value)),
});

function start(body: Uint8Array | null): GmailFlowStatus {
	const { accountId, alias, ...choices } = JSON.parse(new TextDecoder().decode(body ?? undefined));
	starts.push({ accountId, alias, ...choices });
	return {
		id: id(60 + starts.length),
		phase: "awaiting-client",
		accountId: accountId ?? id(59),
		reconnect: accountId !== undefined,
		alias: alias ?? "gmail-1",
		historyLimitDays: 30,
		clientId: null,
		address: null,
		createdAt: Date.UTC(2030, 0, 15, 17, 45),
		expiresAt: Date.UTC(2030, 0, 15, 17, 55),
		remainingMs: 600_000,
		reason: null,
		cleanup: "none",
		...choices,
	};
}

/** The first mailbox has stood still for long, and no other was ever up to date. */
function mailboxes(): MailboxPage {
	const records = page.accounts.map(({ account, generation }, at) => ({
		accountId: account.id,
		generation,
		syncedAt: at === 0 ? Date.UTC(2026, 0, 2, 9) : null,
		stopCode: null,
	}));
	return { mailboxes: records, nextId: null };
}

/** The hub lists a new mailbox as soon as it is connected. */
function connect({ accountId, alias, address, mode }: GmailFlowStatus): void {
	const [known] = page.accounts;
	if (known === undefined || page.accounts.some(({ account }) => account.id === accountId)) return;
	const added = { ...known.account, id: accountId, alias, mode, address } as Account;
	page = { ...page, accounts: [...page.accounts, { account: added, generation: 1 }] };
}

function answer({ operation, body }: DesktopCall): DesktopReply {
	switch (operation) {
		case "status":
			return reply(STATUS);
		case "pageDevices":
			return reply({ epoch: 1, devices: [], nextId: null });
		case "pageAccounts":
			return reply(page);
		case "pageMailboxes":
			return reply(mailboxes());
		case "startGmailFlow":
			flow = start(body);
			break;
		case "cancelGmailFlow":
			if (flow !== undefined) flow = { ...flow, phase: "failed", reason: "cancelled" };
			break;
		case "getGmailFlow":
			break;
		default:
			return reply({ code: "NOT_FOUND" }, 404);
	}
	if (flow === undefined) return reply({ code: "NOT_FOUND" }, 404);
	return reply(how === "wrong" ? { ...flow, phase: "approved", code: "DYTEST-code" } : flow);
}

const bridge: DesktopBridge = {
	async request(call) {
		asked.push(call.operation);
		if (how === "lost") throw new Error("DYTEST no connection");
		return how === "locked" ? reply({ code: "UNAVAILABLE" }, 503) : answer(call);
	},
	subscribe(_after, signal, receive) {
		hear = receive;
		receive(JSON.stringify({ type: "ready", cursor: "0" }));
		return new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
	},
	async openReview({ kind, ids }) {
		reviews.push([kind, ...ids].join(" "));
		return "opened";
	},
	async close() {},
};

const platform = createDesktopPlatform(bridge);
const notShown = (): Promise<never> => Promise.reject(new Error("DYTEST not shown here"));
const controller = createDesktopController({
	hub: platform,
	settings: { getOwnerSettings: notShown, putOwnerSettings: notShown },
});
const fixture: AccountsFixture = {
	move(changes) {
		if (flow === undefined) throw new Error("DYTEST no sign-in to move");
		flow = { ...flow, ...changes };
		if (flow.phase !== "connected") return;
		connect(flow);
		events += 1;
		const ids = [flow.accountId];
		hear?.(
			JSON.stringify({ type: "event", cursor: String(events), kind: "accounts.changed", ids }),
		);
	},
	answer(next) {
		how = next;
	},
	asked,
	starts,
	reviews,
};
Object.defineProperty(window, "accounts", { value: fixture });

const root = document.getElementById("root");
if (root === null) throw new Error("DYTEST no root");
createRoot(root).render(
	<main>
		<h1>DYTEST accounts</h1>
		<DesktopScreens controller={controller} />
	</main>,
);
createEventSession({ platform, refetch: controller.refetch }).start();

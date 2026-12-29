import type { EventFrame } from "@draftyak/protocol/device-api";
import type { SendRefusal } from "@draftyak/protocol/inbox-api";
import { mountApplication } from "../src/app/mount-application.tsx";
import type { SpaPlatform } from "../src/platform/spa-platform.ts";
import { id, type ScriptedMail, scriptedMail } from "../test/app/scripted-mail.ts";

export interface ScriptedHub extends Pick<ScriptedMail, "writeDraft" | "putSend"> {
	readonly requests: readonly string[];
	readonly streams: number;
	readonly closed: boolean;
	setReachable(reachable: boolean): void;
	/** A restore signed every account out; `false` once each has a new sign-in. */
	setRestored(restored: boolean): void;
	/** The next request to send or discard a reply is refused, or it's done and its answer is lost. */
	spoilNext(how: SendRefusal | "FORBIDDEN" | "answer lost"): void;
	/** The hub forgets this account and says that something changed. */
	loseAccount(value: number): void;
	sendEvent(): void;
	close(): Promise<void>;
}
declare global {
	interface Window {
		readonly hubForTest: ScriptedHub;
		/** Set before the page starts, for a hub that is off at first. */
		readonly hubOffForTest?: boolean;
	}
}

const mail = scriptedMail();
let reachable = window.hubOffForTest !== true;
let closed = false;
let restored = false;
let spoiled: Parameters<ScriptedHub["spoilNext"]>[0] | undefined;
let streams = 0;
let cursor = 0;
let receiveFrame: ((frame: EventFrame) => void) | undefined;
let settings: unknown = {
	zone: "UTC",
	workingHours: { days: ["mon", "tue"], start: "09:00", end: "17:00" },
};
const requests: string[] = [];
const accounts = new Map([
	[1, "first"],
	[2, "second"],
]);

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function account(value: number, alias: string) {
	return {
		account: {
			channel: "email",
			id: id(value),
			userId: id(800),
			alias,
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 0,
			pluginInstanceId: id(801),
			address: `mailbox${value}@example.test`,
		},
		generation: 1,
		signInNeeded: restored ? "restored" : null,
	};
}

const platform: SpaPlatform = {
	async fetch(request) {
		const url = new URL(request.url);
		requests.push(`${request.method} ${url.pathname}${url.search}`);
		if (!reachable) throw new Error("DYTEST private transport detail");
		if (url.pathname === "/api/v1/accounts")
			return json({
				accounts: [...accounts].map(([value, alias]) => account(value, alias)),
				nextId: null,
			});
		if (url.pathname === "/api/v1/settings") {
			if (request.method === "PUT") settings = await request.json();
			return json(settings);
		}
		if (url.pathname === "/device/v1/scheduling")
			return json({ mode: "service", scheduler: "running", syncPaused: false });
		const how = /\/(?:discard|send-requests)$/.test(url.pathname) ? spoiled : undefined;
		if (how !== undefined) spoiled = undefined;
		if (how === "FORBIDDEN") return json({ code: how }, 403);
		if (how !== undefined && how !== "answer lost") return json({ kind: "refused", reason: how });
		const answer = await mail.answer(request);
		if (how === "answer lost") throw new Error("DYTEST private transport detail");
		return answer === undefined ? json({ code: "NOT_FOUND" }, 404) : json(answer);
	},
	events(_request, signal, receive) {
		if (!reachable) return Promise.reject(new Error("DYTEST private stream detail"));
		streams++;
		receiveFrame = receive;
		receive({ type: "ready", cursor: `DYTEST-${cursor}` });
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
	},
	async close() {
		closed = true;
	},
};

const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing application root");
const application = mountApplication(element, {
	platform,
	baseUrl: new URL("https://dytest-hub.invalid/"),
});
const scripted: ScriptedHub = {
	get requests() {
		return [...requests];
	},
	get streams() {
		return streams;
	},
	get closed() {
		return closed;
	},
	setReachable(next) {
		reachable = next;
	},
	setRestored(next) {
		restored = next;
		scripted.sendEvent();
	},
	spoilNext(how) {
		spoiled = how;
	},
	writeDraft: mail.writeDraft,
	putSend: mail.putSend,
	loseAccount(value) {
		accounts.delete(value);
		scripted.sendEvent();
	},
	sendEvent() {
		cursor++;
		receiveFrame?.({
			type: "event",
			cursor: `DYTEST-${cursor}`,
			kind: "account.changed",
			ids: [id(1)],
		} as EventFrame);
	},
	close: () => application.close(),
};
Object.defineProperty(window, "hubForTest", { value: scripted });

import type { EventFrame } from "@draftyak/protocol/device-api";
import { mountApplication } from "../src/app/mount-application.tsx";
import type { SpaPlatform } from "../src/platform/spa-platform.ts";
import { id, type ScriptedMail, scriptedMail } from "../test/app/scripted-mail.ts";
import { scriptedProviders } from "../test/app/scripted-providers.ts";

export interface ScriptedHub extends Pick<ScriptedMail, "failRun"> {
	readonly requests: readonly string[];
	readonly streams: number;
	readonly closed: boolean;
	setReachable(reachable: boolean): void;
	/** The hub forgets this account and says that something changed. */
	loseAccount(value: number): void;
	/** The run at work saves this suggestion, and the hub says that something changed. */
	finishRun(body: string): void;
	/** The next request for a suggestion gets this answer, and nothing is started. */
	refuseRun(status: number, answer: unknown): void;
	sendEvent(): void;
	/** What the approval window of the desktop app was asked to show, oldest first. */
	readonly reviews: readonly string[];
	/** The owner enters the PIN in that window, which gives the focus back to the page. */
	confirmReview(): void;
	/** Another device changes the model of a provider. */
	changeModel(name: string, model: string): void;
	close(): Promise<void>;
}
declare global {
	interface Window {
		readonly hubForTest: ScriptedHub;
		/** Set before the page starts, for a hub that is off at first. */
		readonly hubOffForTest?: boolean;
		/** Set before the page starts, for a page outside the desktop app. */
		readonly browserForTest?: boolean;
		/** Set before the page starts, for a hub that says which provider an account uses. */
		readonly routingForTest?: boolean;
	}
}

const providers = scriptedProviders();
const mail = scriptedMail(window.routingForTest === true ? providers.calls : undefined);
const { openReview, ...providerCalls } = providers.calls;
let reachable = window.hubOffForTest !== true;
let closed = false;
let refusedRun: (() => Response) | undefined;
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
		if (url.pathname === "/api/v1/draft-runs" && refusedRun !== undefined) {
			const refused = refusedRun();
			refusedRun = undefined;
			return refused;
		}
		const answer = await mail.answer(request);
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
	platform: window.browserForTest === true ? platform : { ...platform, openReview },
	baseUrl: new URL("https://dytest-hub.invalid/"),
	providerCalls,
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
	loseAccount(value) {
		accounts.delete(value);
		scripted.sendEvent();
	},
	finishRun(body) {
		mail.finishRun(body);
		scripted.sendEvent();
	},
	failRun: mail.failRun,
	refuseRun(status, answer) {
		refusedRun = () => json(answer, status);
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
	get reviews() {
		return providers.reviews.map(({ kind }) => kind);
	},
	confirmReview() {
		providers.confirm();
		window.dispatchEvent(new Event("focus"));
	},
	changeModel(name, model) {
		providers.changeModel(name, model);
		scripted.sendEvent();
	},
	close: () => application.close(),
};
Object.defineProperty(window, "hubForTest", { value: scripted });

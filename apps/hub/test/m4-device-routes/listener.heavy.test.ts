import { connect as connectTcp } from "node:net";
import { afterEach, expect, it } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import {
	answer,
	http,
	type PreparedStandings,
	prepareStandings,
	reply,
	STANDINGS,
	upgrade,
} from "./standings.ts";

requireLoopbackNetworkGuard();
const [
	{ CONFIRMATION_PRESETS },
	{ openNativeDeviceApi },
	{ DEVICE_ROUTE_ALLOWLIST },
	{ sessionFixture, nativeBinding },
	{ AuditPage, DevicePage },
] = await Promise.all([
	import("@draftyak/protocol/entities/device"),
	import("../../src/index.ts"),
	import("../../src/identity/device-routes/allowlist.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../../../web/src/desktop/desktop-records.ts"),
]);

const fixtures: SessionFixture[] = [];
const contexts: NativeDeviceContext[] = [];
afterEach(async () => {
	for (const context of contexts.splice(0)) await context.close();
	for (const fixture of fixtures.splice(0)) await fixture.remove();
});

async function start(): Promise<PreparedStandings & { readonly port: number }> {
	const fixture = sessionFixture("draftyak-device-routes-");
	fixtures.push(fixture);
	const prepared = await prepareStandings(fixture);
	const context = await openNativeDeviceApi(
		{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
		Object.freeze({ testUpstreams: false, runtimeMode: "service" as const }),
	);
	contexts.push(context);
	expect(context.endpoint.address).toBe("127.0.0.1");
	return { ...prepared, port: context.endpoint.port };
}

const ID = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const SETTINGS =
	'{"workingHours":{"days":["mon","wed","fri"],"end":"17:00","start":"09:00"},"zone":"America/Chicago"}';
const REVISION = JSON.stringify({
	expectedRev: 1,
	content: {
		channel: "email",
		to: ["dytest-recipient@example.invalid"],
		cc: [],
		bcc: [],
		subject: "DYTEST subject",
		body: "DYTEST body",
		attachments: [],
	},
});
const SEND_NOW = '{"expectedRev":1,"schedule":{"kind":"now"}}';
const relayStep = (id: string) => (port: number) =>
	http(port, "POST", `/device/v1/accounts/gmail/flow/${id}`, [], "{}");
// A well-formed request where one answers, and a body only its handler can refuse elsewhere.
const REQUESTS: Readonly<Record<string, (port: number) => string>> = {
	bootstrap: (port) => http(port, "POST", "/device/v1/bootstrap", [], '{"pin":"000000"}'),
	"pairing-window": (port) =>
		http(port, "POST", "/device/v1/pairing/windows", [], "{}", "keep-alive"),
	"send-review": (port) => http(port, "GET", "/device/v1/outbox/not-an-id/snapshot"),
	"sync-pause": (port) => http(port, "POST", "/device/v1/sync/pause", [], '{"paused":true}'),
	events: (port) => upgrade(port),
	"device-revocation": (port) => http(port, "POST", "/device/v1/devices/revoke", [], "{}"),
	"recovery-cancel": (port) => http(port, "POST", "/device/v1/recovery/cancel", [], "{}"),
	client: relayStep("client"),
	authorize: relayStep("authorize"),
	relay: relayStep("relay"),
	claim: (port) => http(port, "POST", "/pair/v1/claim", [], "{}", "keep-alive"),
	reveal: (port) => http(port, "POST", "/pair/v1/reveal", [], "{}"),
	putOwnerSettings: (port) => http(port, "PUT", "/api/v1/settings", [], SETTINGS),
	pageConversations: (port) => http(port, "GET", `/api/v1/conversations?accountId=${ID}`),
	getAccount: (port) => http(port, "GET", "/api/v1/accounts/not-an-id"),
	listConversationDrafts: (port) => http(port, "GET", `/api/v1/drafts?conversationId=${ID}`),
	saveDraftRevision: (port) => http(port, "POST", `/api/v1/drafts/${ID}/revisions`, [], REVISION),
	startReplyDraft: (port) =>
		http(port, "POST", `/api/v1/messages/${ID}/drafts`, [], '{"mode":"reply"}'),
	discardDraft: (port) =>
		http(port, "POST", `/api/v1/drafts/${ID}/discard`, [], '{"expectedRev":1}'),
	requestDraftSend: (port) =>
		http(port, "POST", `/api/v1/drafts/${ID}/send-requests`, [], SEND_NOW),
	pageOutboxItems: (port) => http(port, "GET", `/api/v1/outbox?accountId=${ID}`),
	narrowDeviceCapabilities: (port) =>
		http(port, "PUT", `/api/v1/devices/${ID}/capabilities`, [], '{"capabilities":["read"]}'),
	askForDraft: (port) =>
		http(
			port,
			"POST",
			"/api/v1/draft-runs",
			[],
			`{"draftId":"${ID}","expectedRev":1,"instruction":"","routingRevision":null}`,
		),
	stopDraftRun: (port) =>
		http(port, "POST", `/api/v1/draft-runs/${ID}/stop`, ["Content-Length: 0"]),
};
const absent = ["403 FORBIDDEN", "403 FORBIDDEN", ...Array(5).fill("404 NOT_FOUND")];
const forRead = (served: string): string[] => [
	...Array(4).fill("403 FORBIDDEN"),
	served,
	served,
	served,
];
// Every preset that may read may also write drafts.
const forDraft = forRead;
const forDesktop = (served: string): string[] => [...Array(6).fill("403 FORBIDDEN"), served];
// One answer per standing: unknown, revoked, pending, stale, cli, mobile, desktop.
const EXPECTED: Readonly<Record<string, readonly string[]>> = {
	status: ["403 FORBIDDEN", "403 FORBIDDEN", "200", "200", "200", "200", "200"],
	bootstrap: ["403 FORBIDDEN", "403 FORBIDDEN", ...Array(5).fill("409 STALE")],
	"pairing-window": forDesktop("400 INVALID_REQUEST"),
	"send-review": forDesktop("400 INVALID_REQUEST"),
	"new-operation": forDesktop("400 INVALID_REQUEST"),
	"operation-review": forDesktop("404 NOT_FOUND"),
	challenge: forDesktop("400 INVALID_REQUEST"),
	"send-approval": forDesktop("400 INVALID_REQUEST"),
	"pair-confirmation": forDesktop("400 INVALID_REQUEST"),
	login: absent,
	consent: absent,
	"agent-session": absent,
	admin: forDesktop("400 INVALID_REQUEST"),
	"sync-pause": [...Array(5).fill("403 FORBIDDEN"), "200", "200"],
	events: forRead("101"),
	"device-revocation": forDesktop("400 INVALID_REQUEST"),
	"recovery-status": forRead("200"),
	"recovery-cancel": forDesktop("200"),
	"listener-status": forDesktop("200"),
	"listener-removal": forDesktop("400 INVALID_REQUEST"),
	"backup-file": forDesktop("404 NOT_FOUND"),
	"backup-part": forDesktop("400 INVALID_REQUEST"),
	"operation-secret": forDesktop("400 INVALID_REQUEST"),
	"export-status": absent,
	"export-part": absent,
	"export-cancel": absent,
	scheduling: forRead("200"),
	"scheduling-outbox": forRead("200"),
	client: [...Array(6).fill("403 FORBIDDEN"), "400 INVALID_REQUEST"],
	authorize: [...Array(6).fill("403 FORBIDDEN"), "400 INVALID_REQUEST"],
	relay: [...Array(6).fill("403 FORBIDDEN"), "400 INVALID_REQUEST"],
	claim: Array(7).fill("403 PAIR_CLAIM_INVALID"),
	reveal: Array(7).fill("403 PAIR_WINDOW_CLOSED"),
	getOwnerSettings: forRead("200"),
	putOwnerSettings: forDesktop("200"),
	pageDevices: forDesktop("200"),
	// This hub has no plugin release, so there is no registry to list.
	listPlugins: forDesktop("503 UNAVAILABLE"),
	pageAudit: forDesktop("200"),
	pageConversations: forRead("404 NOT_FOUND"),
	pageMessages: forRead("404 NOT_FOUND"),
	getMessageBody: forRead("404 NOT_FOUND"),
	pageAccounts: forRead("200"),
	getAccount: forRead("400 INVALID_REQUEST"),
	getSchedulingNotice: forRead("200"),
	acknowledgeSchedulingNotice: forDesktop("200"),
	pageScheduledSends: forRead("200"),
	// A phone may write drafts but never cancel; the others learn that the hub has no such send.
	cancelOutboxItem: [
		...Array(4).fill("403 FORBIDDEN"),
		"404 NOT_FOUND",
		"403 FORBIDDEN",
		"404 NOT_FOUND",
	],
	listAiInstances: forRead("200"),
	createAiInstance: forDesktop("400 INVALID_REQUEST"),
	changeAiInstance: forDesktop("400 INVALID_REQUEST"),
	// An instance that isn't there any more is an answer of its own.
	removeAiInstance: forDesktop("200"),
	getAiInstanceState: forRead("404 NOT_FOUND"),
	getAccountRouting: forRead("404 NOT_FOUND"),
	chooseAccountProvider: forDesktop("400 INVALID_REQUEST"),
	startGmailFlow: absent,
	getGmailFlow: absent,
	cancelGmailFlow: absent,
	listConversationDrafts: forRead("200"),
	getCurrentDraft: forRead("404 NOT_FOUND"),
	pageDraftRevisions: forRead("404 NOT_FOUND"),
	saveDraftRevision: forDraft("404 NOT_FOUND"),
	startReplyDraft: forDraft("404 NOT_FOUND"),
	discardDraft: forDraft("404 NOT_FOUND"),
	requestDraftSend: forDraft("404 NOT_FOUND"),
	pageOutboxItems: forRead("404 NOT_FOUND"),
	getOutboxItem: forRead("404 NOT_FOUND"),
	withdrawProvider: forDesktop("200"),
	stopAutoDraft: forDesktop("200"),
	narrowDeviceCapabilities: forDesktop("404 NOT_FOUND"),
	// This hub has no provider to draft with.
	askForDraft: forRead("503 UNAVAILABLE"),
	getDraftRun: forRead("503 UNAVAILABLE"),
	stopDraftRun: forRead("503 UNAVAILABLE"),
	// This hub has no composed module, so it knows no operation.
	"operation-authorization": forDesktop("404 NOT_FOUND"),
};

it("answers every route by the caller's role, capability, confirmation and epoch over mTLS", async () => {
	const { port, identities } = await start();
	const settings = http(port, "PUT", "/api/v1/settings", [], SETTINGS);
	expect(await answer(port, identities.desktop, settings)).toBe("200");
	const seen: Record<string, string[]> = {};
	for (const row of DEVICE_ROUTE_ALLOWLIST) {
		const bytes = (
			REQUESTS[row.id] ??
			((to: number) =>
				http(
					to,
					row.method,
					row.path.replace(
						/<id>|\{(?:account|conversation|device|draft|instance|message|outbox|run)Id\}/g,
						ID,
					),
				))
		)(port);
		seen[row.id] = await Promise.all(
			STANDINGS.map((standing) => answer(port, identities[standing], bytes)),
		);
		// Without a client certificate there is no HTTP at all.
		expect(await answer(port, undefined, bytes), row.id).toBe("closed");
	}
	expect(seen).toEqual(EXPECTED);
});

it("serves the owner's settings, accounts and scheduling state to its devices", async () => {
	const { port, identities } = await start();
	const { cli, mobile, desktop } = identities;
	const get = (target: string) => reply(port, cli, http(port, "GET", target));
	const put = (body: string) =>
		answer(port, desktop, http(port, "PUT", "/api/v1/settings", [], body));
	const missing = { status: "404", body: '{"code":"NOT_FOUND"}' };
	expect(await get("/api/v1/settings")).toEqual(missing);
	expect(await put(SETTINGS)).toBe("200");
	for (const body of [
		"",
		"not json",
		SETTINGS.replace("17:00", "25:00"),
		SETTINGS.replace(/\}$/, ',"extra":1}'),
		SETTINGS.replace(/\}$/, ',"zone":"America/Chicago"}'),
		`"${"x".repeat(4096)}"`,
	])
		expect(await put(body), body.slice(0, 40)).toBe("400 INVALID_REQUEST");
	expect(await get("/api/v1/settings")).toEqual({ status: "200", body: SETTINGS });
	const none = { status: "200", body: '{"accounts":[],"nextId":null}' };
	expect(await get("/api/v1/accounts")).toEqual(none);
	expect(await get(`/api/v1/accounts?afterId=${ID}`)).toEqual(none);
	expect(await get(`/api/v1/accounts/${ID}`)).toEqual(missing);
	expect(await get("/api/v1/ai/instances")).toEqual({ status: "200", body: '{"instances":[]}' });
	expect(await get("/api/v1/ai/instances?state=enabled")).toEqual(missing);
	for (const query of ["", "afterId=", "afterId=x", `afterId=${ID}&limit=1`, "access_token=x"])
		expect((await get(`/api/v1/accounts?${query}`)).status, query).toBe("400");
	const state = (paused: boolean) => ({
		status: "200",
		body: `{"mode":"service","scheduler":"unavailable","syncPaused":${paused}}`,
	});
	expect(await get("/device/v1/scheduling")).toEqual(state(false));
	const pause = http(port, "POST", "/device/v1/sync/pause", [], '{"paused":true}');
	expect(await answer(port, mobile, pause)).toBe("200");
	expect(await get("/device/v1/scheduling")).toEqual(state(true));
});

it("lists the owner's devices and the audit log in the form the desktop's screens read", async () => {
	const { port, identities, ids } = await start();
	const get = async (target: string): Promise<unknown> => {
		const { status, body } = await reply(port, identities.desktop, http(port, "GET", target));
		expect(status, target).toBe("200");
		return JSON.parse(body);
	};
	const { epoch, devices, nextId } = DevicePage.parse(await get("/api/v1/devices"));
	expect(nextId).toBeNull();
	const standing = Object.fromEntries(
		devices.map(({ id, capabilities, revoked, confirmedEpoch }) => [
			id,
			[capabilities, revoked, confirmedEpoch],
		]),
	);
	expect(standing).toEqual({
		[ids.desktop]: [CONFIRMATION_PRESETS.desktop, false, epoch],
		[ids.mobile]: [CONFIRMATION_PRESETS.mobile, false, epoch],
		[ids.cli]: [CONFIRMATION_PRESETS.cli, false, epoch],
		[ids.revoked]: [[], true, epoch],
		[ids.pending]: [[], false, null],
		[ids.stale]: [[], false, epoch - 1],
	});
	const [first] = devices;
	expect(DevicePage.parse(await get(`/api/v1/devices?afterId=${first?.id}`)).devices).toEqual(
		devices.slice(1),
	);
	const { events } = AuditPage.parse(await get("/api/v1/audit"));
	expect(events.some(({ refs }) => Object.values(refs).includes(ids.revoked))).toBe(true);
	expect(AuditPage.parse(await get(`/api/v1/audit?beforeId=${events[0]?.id}`)).events[0]).toEqual(
		events[1],
	);
	for (const target of [
		"/api/v1/devices?",
		"/api/v1/devices?afterId=x",
		`/api/v1/devices?beforeId=${ID}`,
		`/api/v1/audit?afterId=${ID}`,
		`/api/v1/audit?beforeId=${ID}`,
	])
		expect(await answer(port, identities.desktop, http(port, "GET", target)), target).toBe(
			"400 INVALID_REQUEST",
		);
	expect(await answer(port, identities.desktop, http(port, "POST", "/api/v1/devices"))).toBe(
		"400 INVALID_REQUEST",
	);
});

it("accepts nothing but the client certificate as a credential", async () => {
	const { port, identities } = await start();
	const target = "/device/v1/scheduling/outbox";
	const { desktop, pending, unknown } = identities;
	expect(await answer(port, desktop, http(port, "GET", target))).toBe("200");
	for (const header of [
		"Authorization: Bearer DYTEST-token",
		"Authorization: Basic RFlURVNUOng=",
		"Cookie: session=DYTEST",
	]) {
		for (const identity of [desktop, pending, unknown]) {
			expect(await answer(port, identity, http(port, "GET", target, [header]))).toBe(
				"403 FORBIDDEN",
			);
			expect(await answer(port, identity, upgrade(port, [header]))).toBe(
				identity === desktop ? "403" : "403 FORBIDDEN",
			);
		}
		expect(await answer(port, undefined, http(port, "GET", target, [header]))).toBe("closed");
	}
	for (const query of ["access_token=DYTEST", "token=DYTEST", ""])
		expect(await answer(port, desktop, http(port, "GET", `${target}?${query}`))).toBe(
			"404 NOT_FOUND",
		);
	// An older TLS version and plain HTTP reach no route either, whoever asks.
	const bytes = http(port, "GET", target);
	expect(await answer(port, desktop, bytes, { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" })).toBe(
		"no TLS",
	);
	const plain = await new Promise<string>((resolve) => {
		const socket = connectTcp({ host: "127.0.0.1", port }, () => socket.write(bytes));
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk.toString("latin1");
		});
		socket.on("error", () => {});
		socket.once("close", () => resolve(received));
	});
	expect(plain).not.toContain("HTTP/1.1");
});

it("refuses a request before any of its body arrives", async () => {
	const { port, identities } = await start();
	const announced = (target: string): string =>
		[
			`POST ${target} HTTP/1.1`,
			`Host: 127.0.0.1:${port}`,
			"Content-Type: application/json",
			"Content-Length: 900",
			"",
			"",
		].join("\r\n");
	for (const [standing, target, expected] of [
		["revoked", "/device/v1/sync/pause", "403 FORBIDDEN"],
		["cli", "/device/v1/sync/pause", "403 FORBIDDEN"],
		["mobile", "/device/v1/pairing/windows", "403 FORBIDDEN"],
		["desktop", "/device/v1/bootstrap", "409 STALE"],
		["cli", "/device/v1/operations", "403 FORBIDDEN"],
		["mobile", "/device/v1/admin", "403 FORBIDDEN"],
		["mobile", "/device/v1/backup/parts", "403 FORBIDDEN"],
		["mobile", "/device/v1/listeners/remove", "403 FORBIDDEN"],
		["mobile", `/device/v1/operations/${ID}/secret`, "403 FORBIDDEN"],
		["desktop", "/device/v1/login", "404 NOT_FOUND"],
		["pending", `/api/v1/scheduling/outbox/${ID}/cancel`, "403 FORBIDDEN"],
		["pending", `/api/v1/drafts/${ID}/revisions`, "403 FORBIDDEN"],
		["revoked", `/api/v1/drafts/${ID}/send-requests`, "403 FORBIDDEN"],
		["desktop", `/api/v1/scheduling/outbox/${ID}/cancel`, "400 INVALID_REQUEST"],
	] as const)
		expect(await answer(port, identities[standing], announced(target)), target).toBe(expected);
});

it("opens one loopback listener and no browser, MCP or issuer port beside it", async () => {
	const listeners = (): number =>
		process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
	const before = listeners();
	const { port, identities } = await start();
	expect(listeners() - before).toBe(1);
	for (const target of [
		"/",
		"/login",
		"/mcp",
		"/.well-known/oauth-authorization-server",
		"/.well-known/oauth-protected-resource",
		"/oauth/token",
		"/openapi.json",
		"/host/v1",
	])
		expect(await answer(port, identities.desktop, http(port, "GET", target)), target).toBe(
			"404 NOT_FOUND",
		);
	await contexts[0]?.close();
	expect(listeners()).toBe(before);
});

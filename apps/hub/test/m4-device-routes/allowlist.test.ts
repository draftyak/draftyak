import { readFileSync } from "node:fs";
import { DEVICE_API_CAPABILITIES, routeAllows } from "@draftyak/protocol/device-api";
import { CONFIRMATION_PRESETS, type DeviceCapability } from "@draftyak/protocol/entities/device";
import { hubRuntimeRouteAllows } from "@draftyak/protocol/hub-runtime";
import { oauthRelayRouteAllows } from "@draftyak/protocol/oauth-relay";
import { expect, it } from "vitest";
import { decideRoute, type PeerFacts } from "../../src/authz/decide.ts";
import {
	DEVICE_ROUTE_ALLOWLIST,
	type DeviceRouteRow,
	decideDeviceRequest,
	deviceRouteRefusal,
} from "../../src/identity/device-routes/allowlist.ts";

const ID = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const CAPABILITIES = CONFIRMATION_PRESETS.desktop;
const desktop: PeerFacts = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 2,
	confirmedEpoch: 2,
	capabilities: CAPABILITIES,
	sidecarClaim: false,
	bootstrapDone: true,
};
const pending: PeerFacts = { ...desktop, confirmedEpoch: null, capabilities: [] };
const unknown: PeerFacts = { ...pending, known: false };
const revoked: PeerFacts = { ...desktop, revoked: true };
const at = (row: DeviceRouteRow): string =>
	row.path.replace(
		/<id>|\{(?:account|conversation|device|draft|instance|message|outbox|run)Id\}/g,
		ID,
	);
const ask = (peer: PeerFacts, row: DeviceRouteRow): string | undefined =>
	decideDeviceRequest(peer, row.method, at(row));

it("lists every route of the device listener with its right, confirmation and state", () => {
	expect(
		DEVICE_ROUTE_ALLOWLIST.map((row) =>
			[row.id, row.method, row.path, row.capability ?? "-", row.confirmation, row.state].join(" "),
		),
	).toEqual([
		"status GET /device/v1/status - known served",
		"bootstrap POST /device/v1/bootstrap - sidecar-bootstrap served",
		"pairing-window POST /device/v1/pairing/windows approve confirmed served",
		"send-review GET /device/v1/outbox/<id>/snapshot approve confirmed served",
		"new-operation POST /device/v1/operations requiredCapability confirmed served",
		"operation-review GET /device/v1/operations/<id> requiredCapability confirmed served",
		"challenge POST /device/v1/challenges requiredCapability confirmed served",
		"send-approval POST /device/v1/approval/send approve confirmed served",
		"pair-confirmation POST /device/v1/pair-confirmations approve confirmed served",
		"login POST /device/v1/login approve confirmed postponed",
		"consent POST /device/v1/consents approve confirmed postponed",
		"agent-session POST /device/v1/agent-sessions approve confirmed postponed",
		"admin POST /device/v1/admin admin confirmed served",
		"sync-pause POST /device/v1/sync/pause organize confirmed served",
		"events GET /device/v1/events read confirmed served",
		"device-revocation POST /device/v1/devices/revoke approve confirmed served",
		"recovery-status GET /device/v1/recovery read confirmed served",
		"recovery-cancel POST /device/v1/recovery/cancel approve confirmed served",
		"listener-status GET /device/v1/listeners admin confirmed served",
		"listener-removal POST /device/v1/listeners/remove admin confirmed served",
		"backup-file GET /device/v1/operations/<id>/backup admin confirmed served",
		"backup-part POST /device/v1/backup/parts admin confirmed served",
		"operation-secret POST /device/v1/operations/<id>/secret admin confirmed served",
		"export-status GET /device/v1/operations/<id>/export admin confirmed reserved",
		"export-part POST /device/v1/export/parts admin confirmed reserved",
		"export-cancel POST /device/v1/export/cancel admin confirmed reserved",
		"scheduling GET /device/v1/scheduling read confirmed served",
		"scheduling-outbox GET /device/v1/scheduling/outbox read confirmed served",
		"client POST /device/v1/accounts/gmail/flow/client admin confirmed served",
		"authorize POST /device/v1/accounts/gmail/flow/authorize admin confirmed served",
		"relay POST /device/v1/accounts/gmail/flow/relay admin confirmed served",
		"claim POST /pair/v1/claim - unpaired served",
		"reveal POST /pair/v1/reveal - unpaired served",
		"getOwnerSettings GET /api/v1/settings read confirmed served",
		"putOwnerSettings PUT /api/v1/settings admin confirmed served",
		"pageDevices GET /api/v1/devices admin confirmed served",
		"listPlugins GET /api/v1/plugins admin confirmed served",
		"pageAudit GET /api/v1/audit admin confirmed served",
		"pageConversations GET /api/v1/conversations read confirmed served",
		"pageMessages GET /api/v1/conversations/{conversationId}/messages read confirmed served",
		"getMessageBody GET /api/v1/messages/{messageId}/body read confirmed served",
		"pageAccounts GET /api/v1/accounts read confirmed served",
		"getAccount GET /api/v1/accounts/{accountId} read confirmed served",
		"getSchedulingNotice GET /api/v1/scheduling/notice read confirmed served",
		"acknowledgeSchedulingNotice PUT /api/v1/scheduling/notice admin confirmed served",
		"pageScheduledSends GET /api/v1/scheduling/outbox read confirmed served",
		"cancelOutboxItem POST /api/v1/scheduling/outbox/{outboxId}/cancel draft confirmed served",
		"listAiInstances GET /api/v1/ai/instances read confirmed served",
		"createAiInstance POST /api/v1/ai/instances admin confirmed served",
		"changeAiInstance PUT /api/v1/ai/instances/{instanceId} admin confirmed served",
		"removeAiInstance POST /api/v1/ai/instances/{instanceId}/remove admin confirmed served",
		"getAiInstanceState GET /api/v1/ai/instances/{instanceId}/state read confirmed served",
		"getAccountRouting GET /api/v1/ai/accounts/{accountId}/routing read confirmed served",
		"chooseAccountProvider PUT /api/v1/ai/accounts/{accountId}/provider admin confirmed served",
		"startGmailFlow POST /api/v1/accounts/gmail/flow/start admin confirmed reserved",
		"getGmailFlow GET /api/v1/accounts/gmail/flow/current admin confirmed reserved",
		"cancelGmailFlow POST /api/v1/accounts/gmail/flow/cancel admin confirmed reserved",
		"listConversationDrafts GET /api/v1/drafts read confirmed served",
		"getCurrentDraft GET /api/v1/drafts/{draftId} read confirmed served",
		"pageDraftRevisions GET /api/v1/drafts/{draftId}/revisions read confirmed served",
		"saveDraftRevision POST /api/v1/drafts/{draftId}/revisions draft confirmed served",
		"startReplyDraft POST /api/v1/messages/{messageId}/drafts draft confirmed served",
		"discardDraft POST /api/v1/drafts/{draftId}/discard draft confirmed served",
		"requestDraftSend POST /api/v1/drafts/{draftId}/send-requests draft confirmed served",
		"pageOutboxItems GET /api/v1/outbox read confirmed served",
		"getOutboxItem GET /api/v1/outbox/{outboxId} read confirmed served",
		"withdrawProvider POST /api/v1/policy/providers/{accountId}/{instanceId}/withdraw admin confirmed served",
		"stopAutoDraft POST /api/v1/policy/auto-draft/{accountId}/stop admin confirmed served",
		"askForDraft POST /api/v1/draft-runs draft confirmed served",
		"getDraftRun GET /api/v1/draft-runs/{runId} read confirmed served",
		"stopDraftRun POST /api/v1/draft-runs/{runId}/stop draft confirmed served",
		"narrowDeviceCapabilities PUT /api/v1/devices/{deviceId}/capabilities admin confirmed served",
		"operation-authorization GET /device/v1/ai/<id>/authorization admin confirmed served",
	]);
	expect([DEVICE_ROUTE_ALLOWLIST, ...DEVICE_ROUTE_ALLOWLIST].every(Object.isFrozen)).toBe(true);
});

// Any one of these capabilities opens the route to a device confirmed in the current epoch.
const NEEDS: Readonly<Record<string, readonly DeviceCapability[]>> = {
	"pairing-window": ["approve"],
	"send-review": ["approve"],
	"new-operation": ["approve", "admin"],
	"operation-review": ["approve", "admin"],
	challenge: ["approve", "admin"],
	"send-approval": ["approve"],
	"pair-confirmation": ["approve"],
	login: ["approve"],
	consent: ["approve"],
	"agent-session": ["approve"],
	admin: ["admin"],
	"sync-pause": ["organize"],
	events: ["read"],
	"device-revocation": ["approve"],
	"recovery-status": ["read"],
	"recovery-cancel": ["approve"],
	"listener-status": ["admin"],
	"listener-removal": ["admin"],
	"backup-file": ["admin"],
	"backup-part": ["admin"],
	"operation-secret": ["admin"],
	"export-status": ["admin"],
	"export-part": ["admin"],
	"export-cancel": ["admin"],
	scheduling: ["read"],
	"scheduling-outbox": ["read"],
	client: ["admin"],
	authorize: ["admin"],
	relay: ["admin"],
	getOwnerSettings: ["read"],
	putOwnerSettings: ["admin"],
	pageDevices: ["admin"],
	pageAudit: ["admin"],
	pageConversations: ["read"],
	pageMessages: ["read"],
	getMessageBody: ["read"],
	listPlugins: ["admin"],
	pageAccounts: ["read"],
	getAccount: ["read"],
	getSchedulingNotice: ["read"],
	acknowledgeSchedulingNotice: ["admin"],
	pageScheduledSends: ["read"],
	cancelOutboxItem: ["draft"],
	listAiInstances: ["read"],
	createAiInstance: ["admin"],
	changeAiInstance: ["admin"],
	removeAiInstance: ["admin"],
	getAiInstanceState: ["read"],
	getAccountRouting: ["read"],
	chooseAccountProvider: ["admin"],
	startGmailFlow: ["admin"],
	getGmailFlow: ["admin"],
	cancelGmailFlow: ["admin"],
	listConversationDrafts: ["read"],
	getCurrentDraft: ["read"],
	pageDraftRevisions: ["read"],
	saveDraftRevision: ["draft"],
	startReplyDraft: ["draft"],
	discardDraft: ["draft"],
	requestDraftSend: ["draft"],
	pageOutboxItems: ["read"],
	getOutboxItem: ["read"],
	withdrawProvider: ["admin"],
	stopAutoDraft: ["admin"],
	askForDraft: ["draft"],
	getDraftRun: ["read"],
	stopDraftRun: ["draft"],
	narrowDeviceCapabilities: ["admin"],
	"operation-authorization": ["admin"],
};
/** The rule in words, kept apart from the tables it checks. */
function rule(row: DeviceRouteRow, peer: PeerFacts): "FORBIDDEN" | "STALE" | undefined {
	if (row.path.startsWith("/pair/v1/")) return undefined;
	if (peer.role !== "device" || !peer.known || peer.revoked) return "FORBIDDEN";
	if (row.id === "status") return undefined;
	const confirmed = peer.confirmedEpoch === peer.epoch;
	if (row.id === "bootstrap") {
		if (peer.bootstrapDone) return "STALE";
		return peer.sidecarClaim && !confirmed ? undefined : "FORBIDDEN";
	}
	const needs = NEEDS[row.id] ?? expect.unreachable(`no rule for ${row.id}`);
	return confirmed && needs.some((need) => peer.capabilities.includes(need))
		? undefined
		: "FORBIDDEN";
}
/** Every combination of standing, confirmation, capability set and bootstrap state in epoch 2. */
function* peers(role: string): Generator<PeerFacts> {
	for (const [known, isRevoked] of [
		[true, false],
		[true, true],
		[false, false],
	] as const)
		for (const confirmedEpoch of [null, 1, 2, 3])
			for (let mask = 0; mask < 32; mask++)
				for (const bootstrap of [0, 1, 2, 3])
					yield {
						role,
						known,
						revoked: isRevoked,
						epoch: 2,
						confirmedEpoch,
						capabilities: CAPABILITIES.filter((_, bit) => (mask & (1 << bit)) !== 0),
						sidecarClaim: (bootstrap & 1) !== 0,
						bootstrapDone: (bootstrap & 2) !== 0,
					};
}

it("applies one rule for role, capability, confirmation and epoch to every route", () => {
	const answers = new Map<string | undefined, number>();
	const wrong: unknown[] = [];
	for (const role of ["device", "browser"])
		for (const peer of peers(role))
			for (const row of DEVICE_ROUTE_ALLOWLIST) {
				const required = rule(row, peer);
				if ((deviceRouteRefusal(peer, row) === undefined) !== (required === undefined))
					wrong.push([row.id, peer]);
				const paired = peer.role === "device" && peer.known && !peer.revoked;
				const expected = paired && row.state !== "served" ? "NOT_FOUND" : required;
				const answer = ask(peer, row);
				if (answer !== expected) wrong.push([row.id, answer, peer]);
				answers.set(answer, (answers.get(answer) ?? 0) + 1);
			}
	expect(wrong.slice(0, 3)).toEqual([]);
	for (const answer of [undefined, "FORBIDDEN", "NOT_FOUND", "STALE"])
		expect(answers.get(answer), String(answer)).toBeGreaterThan(200);
});

it("is never wider than the route contracts and never blocks what they allow", () => {
	const kinds = [undefined, ...Object.keys(DEVICE_API_CAPABILITIES)];
	const wrong: unknown[] = [];
	for (const peer of peers("device")) {
		const confirmed = peer.known && !peer.revoked && peer.confirmedEpoch === peer.epoch;
		for (const row of DEVICE_ROUTE_ALLOWLIST) {
			const admitted = deviceRouteRefusal(peer, row) === undefined;
			if (row.contract === "hub-runtime") {
				if (admitted !== hubRuntimeRouteAllows(row.id, peer)) wrong.push([row.id, peer]);
			} else if (row.contract === "oauth-relay") {
				if (admitted !== oauthRelayRouteAllows(row.id, peer)) wrong.push([row.id, peer]);
			} else if (row.contract === "device-api") {
				if (row.capability !== "requiredCapability" && row.id !== "pair-confirmation") {
					if (admitted !== routeAllows(row.id, peer)) wrong.push([row.id, peer]);
				} else if (!admitted && confirmed && !peer.sidecarClaim && peer.bootstrapDone) {
					// The kind and preset travel in the body, so refusing here must refuse them all.
					for (const kind of kinds)
						for (const preset of ["desktop", "mobile", "cli"])
							if (routeAllows(row.id, peer, { ...(kind === undefined ? {} : { kind }), preset }))
								wrong.push([row.id, kind, preset, peer]);
				} else if (admitted && !confirmed) wrong.push([row.id, peer]);
			}
		}
	}
	expect(wrong.slice(0, 3)).toEqual([]);
});

it("gives each confirmation preset exactly its own routes", () => {
	const reach = (peer: PeerFacts): string[] =>
		DEVICE_ROUTE_ALLOWLIST.filter((row) => deviceRouteRefusal(peer, row) === undefined).map(
			(row) => row.id,
		);
	const open = ["claim", "reveal"];
	expect(reach(unknown)).toEqual(open);
	expect(reach(pending)).toEqual(["status", ...open]);
	expect(reach({ ...pending, sidecarClaim: true, bootstrapDone: false })).toEqual([
		"status",
		"bootstrap",
		...open,
	]);
	const read = ["events", "recovery-status", "scheduling", "scheduling-outbox", ...open];
	const product = [
		"getOwnerSettings",
		"pageConversations",
		"pageMessages",
		"getMessageBody",
		"pageAccounts",
		"getAccount",
		"getSchedulingNotice",
		"pageScheduledSends",
		"cancelOutboxItem",
		"listAiInstances",
		"getAiInstanceState",
		"getAccountRouting",
		"listConversationDrafts",
		"getCurrentDraft",
		"pageDraftRevisions",
		"saveDraftRevision",
		"startReplyDraft",
		"discardDraft",
		"requestDraftSend",
		"pageOutboxItems",
		"getOutboxItem",
		"askForDraft",
		"getDraftRun",
		"stopDraftRun",
	];
	expect(reach({ ...desktop, capabilities: CONFIRMATION_PRESETS.cli })).toEqual([
		"status",
		...read,
		...product,
	]);
	expect(reach({ ...desktop, capabilities: CONFIRMATION_PRESETS.mobile })).toEqual([
		"status",
		"sync-pause",
		...read,
		...product,
	]);
	expect(reach(desktop)).toEqual(
		DEVICE_ROUTE_ALLOWLIST.map((row) => row.id).filter((id) => id !== "bootstrap"),
	);
	// The same rights from an earlier epoch reach nothing beyond the device's own status.
	expect(reach({ ...desktop, epoch: 3 })).toEqual(["status", ...open]);
});

it("refuses every other role on every route but the two pairing ones", () => {
	for (const role of ["browser", "agent", "plugin", "host", "mobile", "cli", "sms", "Device", ""])
		for (const row of DEVICE_ROUTE_ALLOWLIST) {
			const peer = { ...desktop, role, bootstrapDone: row.id !== "bootstrap", sidecarClaim: true };
			expect(ask(peer, row), `${role} ${row.id}`).toBe(
				row.contract === "pairing" ? undefined : "FORBIDDEN",
			);
			if (row.contract !== "pairing" && row.id !== "bootstrap")
				expect(deviceRouteRefusal(peer, row)).toBe("ROLE_REFUSED");
		}
});

it("tells a certificate it doesn't hold nothing about which routes exist", () => {
	for (const target of [
		...DEVICE_ROUTE_ALLOWLIST.filter((row) => row.contract !== "pairing").map(at),
		"/device/v1/missing",
		"/pair/v1/missing",
		"/",
	])
		for (const method of ["GET", "POST", "PUT", "DELETE"])
			for (const peer of [unknown, revoked])
				expect(decideDeviceRequest(peer, method, target), `${method} ${target}`).toBe("FORBIDDEN");
});

it("matches whole paths in origin form only", () => {
	for (const target of [
		"/device/v1/status/",
		"/device/v1/status?",
		"/device/v1/status?access_token=anything",
		"/device/v1/status#",
		"/device/v1/%73tatus",
		"/device/v1/./status",
		"/device/v1/../v1/status",
		"/device//v1/status",
		"/Device/v1/status",
		"/device/v2/status",
		"/device/v1",
		"/device/v1/outbox//snapshot",
		`/device/v1/outbox/${ID}`,
		`/device/v1/outbox/${ID}/snapshot/`,
		`/device/v1/outbox/${ID}/${ID}/snapshot`,
		"/device/v1/outbox/<id>/snapshot/more",
		"/api/v1/ai/instances?state=enabled",
		`/api/v1/ai/instances/${ID}/`,
		`/api/v1/ai/instances/${ID}?force=1`,
		`/api/v1/ai/instances/${ID}/remove/`,
		`/api/v1/ai/accounts/${ID}`,
		`/api/v1/ai/accounts/${ID}/routing?instance=${ID}`,
	])
		expect(decideDeviceRequest(desktop, "GET", target), target).toBe("NOT_FOUND");
	for (const target of ["//device/v1/status", "https://127.0.0.1/device/v1/status", "*", "", null])
		expect(decideDeviceRequest(desktop, "GET", target), String(target)).toBe("FORBIDDEN");
	for (const method of ["get", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE", "", undefined])
		expect(decideDeviceRequest(desktop, method, "/device/v1/status"), String(method)).toBe(
			"INVALID_REQUEST",
		);
});

it("lets a query through to the paged lists only", () => {
	const asked = (peer: PeerFacts, row: DeviceRouteRow) =>
		decideDeviceRequest(peer, row.method, `${at(row)}?afterId=${ID}`);
	const paged = DEVICE_ROUTE_ALLOWLIST.filter((row) => asked(desktop, row) === undefined);
	expect(paged.map((row) => row.id)).toEqual([
		"pageDevices",
		"pageAudit",
		"pageConversations",
		"pageMessages",
		"pageAccounts",
		"pageScheduledSends",
		"listConversationDrafts",
		"pageDraftRevisions",
		"pageOutboxItems",
	]);
	// A save has the path of the revision list, which only a GET may ask with a query.
	for (const row of DEVICE_ROUTE_ALLOWLIST.filter((row) => !paged.includes(row)))
		expect(asked(desktop, row), row.id).toBe(
			row.id === "saveDraftRevision" ? "INVALID_REQUEST" : "NOT_FOUND",
		);
	for (const row of paged) {
		expect(asked(desktop, { ...row, method: "POST" }), row.id).toBe("INVALID_REQUEST");
		for (const peer of [unknown, revoked, pending, { ...desktop, epoch: 3 }])
			expect(asked(peer, row), row.id).toBe("FORBIDDEN");
	}
});

it("lets a query through to every served route that is described with one", () => {
	const { paths } = JSON.parse(
		readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
	) as {
		paths: Record<
			string,
			Record<string, { operationId: string; parameters?: readonly { in: string }[] }>
		>;
	};
	const described = Object.values(paths)
		.flatMap((operations) => Object.values(operations))
		.filter(({ parameters }) => parameters?.some((parameter) => parameter.in === "query"))
		.map(({ operationId }) => operationId);
	const through = (row: DeviceRouteRow) =>
		decideDeviceRequest(desktop, row.method, `${at(row)}?afterId=${ID}`) === undefined;
	const served = DEVICE_ROUTE_ALLOWLIST.filter((row) => row.state === "served");
	expect(served.filter(through).map((row) => row.id)).toEqual(
		served.filter((row) => described.includes(row.id)).map((row) => row.id),
	);
});

it("opens mail to the devices that may read an account and to nobody else", () => {
	const account = `/api/v1/accounts/${ID}`;
	const mail = [
		`/api/v1/conversations?accountId=${ID}`,
		`/api/v1/conversations?accountId=${ID}&before=0.${ID}`,
		`/api/v1/conversations/${ID}/messages`,
		`/api/v1/conversations/${ID}/messages?before=0.${ID}`,
		`/api/v1/messages/${ID}/body`,
	];
	const phone: PeerFacts = { ...desktop, capabilities: CONFIRMATION_PRESETS.mobile };
	const reader: PeerFacts = { ...desktop, capabilities: ["read"] };
	const blind = CAPABILITIES.filter((capability) => capability !== "read");
	for (const target of mail) {
		for (const peer of [desktop, phone, reader])
			expect(decideDeviceRequest(peer, "GET", target), target).toBeUndefined();
		for (const peer of [
			unknown,
			pending,
			revoked,
			{ ...phone, revoked: true },
			{ ...desktop, epoch: 3 },
			{ ...desktop, capabilities: blind },
		])
			expect(decideDeviceRequest(peer, "GET", target), target).toBe("FORBIDDEN");
	}
	const wrong: unknown[] = [];
	for (const role of ["device", "browser"])
		for (const peer of peers(role))
			for (const target of mail)
				if (decideDeviceRequest(peer, "GET", target) !== decideDeviceRequest(peer, "GET", account))
					wrong.push([target, peer]);
	expect(wrong.slice(0, 3)).toEqual([]);
});

it("opens drafts and sends to the devices that may read or change them and to nobody else", () => {
	const draft = `/api/v1/drafts/${ID}`;
	const reads = [
		`/api/v1/drafts?conversationId=${ID}`,
		draft,
		`${draft}/revisions`,
		`${draft}/revisions?afterRev=3`,
		`/api/v1/outbox?accountId=${ID}`,
		`/api/v1/outbox?accountId=${ID}&before=${ID}`,
		`/api/v1/outbox/${ID}`,
	];
	const changes = [
		`${draft}/revisions`,
		`/api/v1/messages/${ID}/drafts`,
		`${draft}/discard`,
		`${draft}/send-requests`,
	];
	const having = (...capabilities: DeviceCapability[]): PeerFacts => ({ ...desktop, capabilities });
	const { mobile, cli } = CONFIRMATION_PRESETS;
	const refused = [
		unknown,
		pending,
		revoked,
		{ ...having(...mobile), revoked: true },
		{ ...having(...mobile), role: "browser" },
		{ ...desktop, epoch: 3 },
	];
	for (const [method, targets, right] of [
		["GET", reads, "read"],
		["POST", changes, "draft"],
	] as const)
		for (const target of targets) {
			for (const peer of [desktop, having(...mobile), having(...cli), having(right)])
				expect(decideDeviceRequest(peer, method, target), target).toBeUndefined();
			const without = CAPABILITIES.filter((capability) => capability !== right);
			for (const peer of [...refused, having(...without)])
				expect(decideDeviceRequest(peer, method, target), target).toBe("FORBIDDEN");
		}
});

it("names the missing capability when a kind's own right is absent", () => {
	const cli = { ...desktop, capabilities: CONFIRMATION_PRESETS.cli };
	for (const kind of ["approval.send.v1", "pair-confirm.v1", "admin.v1"])
		expect(decideRoute(cli, "challenge", { kind }), kind).toBe("CAPABILITY_MISSING");
	for (const kind of ["pair-confirm", "plugin.install", "data.export"])
		expect(decideRoute(cli, "new-operation", { kind }), kind).toBe("CAPABILITY_MISSING");
	for (const [route, kind] of [
		["challenge", "data.export"],
		["new-operation", "admin.v1"],
	] as const)
		expect(decideRoute(desktop, route, { kind }), kind).toBe("KIND_UNKNOWN");
});

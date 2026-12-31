import { readFileSync } from "node:fs";
import { DEVICE_API_CAPABILITIES } from "@draftyak/protocol/device-api";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { expect, it } from "vitest";
import { NATIVE_API_ROUTE_DESCRIPTORS } from "../../src/api/router.ts";
import { decideRoute, type PeerFacts } from "../../src/authz/decide.ts";
import { AuthzError, deviceApiError } from "../../src/authz/errors.ts";
import {
	DEVICE_ROUTE_ALLOWLIST,
	decideDeviceRequest,
} from "../../src/identity/device-routes/allowlist.ts";

// The strongest device there is: whatever it can't reach, nobody can.
const strongest: PeerFacts = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 1,
	confirmedEpoch: 1,
	capabilities: CONFIRMATION_PRESETS.desktop,
	sidecarClaim: false,
	bootstrapDone: true,
};
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

it("has no browser login, consent, agent, tool, host, mobile, MCP or issuer route", () => {
	for (const target of [
		"/device/v1/login",
		"/device/v1/consents",
		"/device/v1/agent-sessions",
		"/device/v1/access",
		"/device/v1/tools",
		"/device/v1/tools/call",
		"/device/v1/hosts",
		"/device/v1/mobile",
		"/device/v1/push",
		"/device/v1/sms",
		"/login",
		"/logout",
		"/login/code",
		"/mcp",
		"/mcp/v1",
		"/sse",
		"/host/v1",
		"/mobile/v1",
		"/oauth/authorize",
		"/oauth/token",
		"/oauth/register",
		"/oauth/revoke",
		"/oauth/google/callback",
		"/.well-known/oauth-authorization-server",
		"/.well-known/oauth-protected-resource",
		"/.well-known/openid-configuration",
		"/.well-known/jwks.json",
		"/api/v1/login",
		"/api/v1/session",
		"/api/v1/ai",
		"/api/v1/approvals",
		"/api/v1/admin",
		"/api/v1/devices/revoke",
		"/api/v1/plugins/install",
		"/api/v1/audit/export",
		"/api/v1/pairing",
		"/api/v1/events",
		"/api/v1/tools",
		"/api/v1/grants",
		"/api/v1/hosts",
		"/api/v1/openapi.json",
		"/openapi.json",
		"/",
	])
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				"NOT_FOUND",
			);
	expect(
		DEVICE_ROUTE_ALLOWLIST.filter((row) => row.state === "postponed").map((row) => row.path),
	).toEqual(["/device/v1/login", "/device/v1/consents", "/device/v1/agent-sessions"]);
});

it("has no mail route but the two lists and one message's body, and none that changes mail", () => {
	const id = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
	const before = `before=0.${id}`;
	for (const target of [
		"/api/v1/mail",
		"/api/v1/conversations/",
		`/api/v1/conversations/${id}`,
		`/api/v1/conversations/${id}/`,
		`/api/v1/conversations/${id}?${before}`,
		`/api/v1/conversations/${id}/messages/`,
		`/api/v1/conversations/${id}/messages/${id}`,
		`/api/v1/conversations/${id}/messages/${id}/body`,
		"/api/v1/conversations//messages",
		"/api/v1/messages",
		`/api/v1/messages?conversationId=${id}`,
		`/api/v1/messages/${id}`,
		`/api/v1/messages/${id}/body/`,
		`/api/v1/messages/${id}/body?`,
		`/api/v1/messages/${id}/body?${before}`,
		"/api/v1/messages//body",
		`/api/v1/messages/${id}/raw`,
		`/api/v1/messages/${id}/html`,
		`/api/v1/messages/${id}/headers`,
		`/api/v1/messages/${id}/attachments`,
		`/api/v1/accounts/${id}/conversations`,
		"/api/v1/search",
	])
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				"NOT_FOUND",
			);
	for (const target of [
		`/api/v1/conversations?accountId=${id}`,
		`/api/v1/conversations/${id}/messages`,
		`/api/v1/messages/${id}/body`,
	])
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				method === "GET" ? undefined : "INVALID_REQUEST",
			);
});

it("has no draft or outbox route that approves, sends or cancels", () => {
	const id = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
	const draft = `/api/v1/drafts/${id}`;
	const item = `/api/v1/outbox/${id}`;
	const reply = `/api/v1/messages/${id}/drafts`;
	for (const target of [
		"/api/v1/drafts/",
		`${draft}/`,
		`${draft}?conversationId=${id}`,
		`${draft}/approve`,
		`${draft}/approvals`,
		`${draft}/send`,
		`${draft}/sends`,
		`${draft}/flags`,
		`${draft}/restore`,
		`${draft}/send-requests/`,
		`${draft}/send-requests?approved=1`,
		`${draft}/send-requests/${id}`,
		`${draft}/send-requests/${id}/approve`,
		`${draft}/discard/`,
		`${draft}/discard?expectedRev=1`,
		`${draft}/revisions/`,
		`${draft}/revisions/1`,
		"/api/v1/drafts//revisions",
		"/api/v1/drafts//send-requests",
		`${reply}/`,
		`${reply}?mode=reply`,
		`${reply}/${id}`,
		"/api/v1/messages//drafts",
		`/api/v1/conversations/${id}/drafts`,
		`/api/v1/accounts/${id}/drafts`,
		"/api/v1/outbox/",
		`${item}/`,
		`${item}?accountId=${id}`,
		`${item}/approve`,
		`${item}/cancel`,
		`${item}/claim`,
		`${item}/reschedule`,
		`${item}/retry`,
		`${item}/send`,
		`${item}/snapshot`,
		`/api/v1/accounts/${id}/outbox`,
		"/api/v1/sends",
	])
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				"NOT_FOUND",
			);
	for (const [target, ...methods] of [
		[`/api/v1/drafts?conversationId=${id}`, "GET"],
		[draft, "GET"],
		[`${draft}/revisions`, "GET", "POST"],
		[`${draft}/revisions?afterRev=1`, "GET"],
		[reply, "POST"],
		[`${draft}/discard`, "POST"],
		[`${draft}/send-requests`, "POST"],
		[`/api/v1/outbox?accountId=${id}`, "GET"],
		[item, "GET"],
	] as const)
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				(methods as readonly string[]).includes(method) ? undefined : "INVALID_REQUEST",
			);
});

it("publishes only the settings, device, plugin, audit, mail, account, sign-in, scheduling, policy, AI, draft, draft run, outbox and device rights routes, for devices, in its API description", () => {
	const document = JSON.parse(
		readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
	) as {
		paths: Record<string, Record<string, Record<string, unknown>>>;
		components: Record<string, unknown>;
	};
	const published = Object.entries(document.paths).flatMap(([path, operations]) =>
		Object.entries(operations).map(([method, operation]) => {
			expect(operation["x-draftyak-native-only"], path).toBe(true);
			expect(Object.hasOwn(operation, "security"), path).toBe(false);
			return `${method.toUpperCase()} ${path} ${operation["x-draftyak-capability"]}`;
		}),
	);
	expect(published.toSorted()).toEqual([
		"GET /api/v1/accounts read",
		"GET /api/v1/accounts/gmail/flow/current admin",
		"GET /api/v1/accounts/{accountId} read",
		"GET /api/v1/ai/accounts/{accountId}/routing read",
		"GET /api/v1/ai/instances read",
		"GET /api/v1/ai/instances/{instanceId}/state read",
		"GET /api/v1/audit admin",
		"GET /api/v1/conversations read",
		"GET /api/v1/conversations/{conversationId}/messages read",
		"GET /api/v1/devices admin",
		"GET /api/v1/draft-runs/{runId} read",
		"GET /api/v1/drafts read",
		"GET /api/v1/drafts/{draftId} read",
		"GET /api/v1/drafts/{draftId}/revisions read",
		"GET /api/v1/messages/{messageId}/body read",
		"GET /api/v1/outbox read",
		"GET /api/v1/outbox/{outboxId} read",
		"GET /api/v1/plugins admin",
		"GET /api/v1/scheduling/notice read",
		"GET /api/v1/scheduling/outbox read",
		"GET /api/v1/settings read",
		"POST /api/v1/accounts/gmail/flow/cancel admin",
		"POST /api/v1/accounts/gmail/flow/start admin",
		"POST /api/v1/ai/instances admin",
		"POST /api/v1/ai/instances/{instanceId}/remove admin",
		"POST /api/v1/draft-runs draft",
		"POST /api/v1/draft-runs/{runId}/stop draft",
		"POST /api/v1/drafts/{draftId}/discard draft",
		"POST /api/v1/drafts/{draftId}/revisions draft",
		"POST /api/v1/drafts/{draftId}/send-requests draft",
		"POST /api/v1/messages/{messageId}/drafts draft",
		"POST /api/v1/policy/auto-draft/{accountId}/stop admin",
		"POST /api/v1/policy/providers/{accountId}/{instanceId}/withdraw admin",
		"POST /api/v1/scheduling/outbox/{outboxId}/cancel draft",
		"PUT /api/v1/ai/accounts/{accountId}/provider admin",
		"PUT /api/v1/ai/instances/{instanceId} admin",
		"PUT /api/v1/devices/{deviceId}/capabilities admin",
		"PUT /api/v1/scheduling/notice admin",
		"PUT /api/v1/settings admin",
	]);
	// No bearer, cookie or OAuth scheme is offered beside the client certificate.
	expect(Object.keys(document.components)).toEqual(["schemas"]);
	expect(
		NATIVE_API_ROUTE_DESCRIPTORS.map(
			(route) => `${route.method} ${route.path} ${route.security.capability}`,
		).toSorted(),
	).toEqual(published.toSorted());
});

it("refuses postponed routes and kinds with fixed codes", () => {
	for (const route of ["login", "consent", "agent-session"])
		expect(decideRoute(strongest, route), route).toBe("ROUTE_UNAVAILABLE");
	for (const route of ["mcp", "issuer", "tool", "host", "constructor", "__proto__", ""])
		expect(decideRoute(strongest, route), route).toBe("ROUTE_UNKNOWN");
	const outcome = (kind: string): string =>
		decideRoute(strongest, kind.endsWith(".v1") ? "challenge" : "new-operation", {
			kind,
			preset: "desktop",
		}) ?? "allowed";
	const kinds = Object.groupBy(Object.keys(DEVICE_API_CAPABILITIES), outcome);
	expect(kinds).toEqual({
		allowed: [
			"approval.send.v1",
			"pair-confirm.v1",
			"admin.v1",
			"pair-confirm",
			"plugin.install",
			"plugin.upgrade",
			"account.connect",
			"account.disconnect",
			"account.mode-full",
			"policy.routing-loosen",
			"policy.auto-draft-enable",
			"tool.secret-set",
			"access.bind-address-add",
			"access.advertised-addresses-set",
			"security.device-capabilities",
			"security.pin-change",
			"security.key-rotate",
			"data.export",
			"data.backup",
			"ai.credential-connect",
			"ai.credential-disconnect",
		],
		KIND_UNAVAILABLE: [
			"login.v1",
			"consent.v1",
			"agent-session.v1",
			"login",
			"consent",
			"agent-session",
			"tool.instance-create",
			"tool.enable",
			"tool.posture-no-train",
			"access.token-mint",
			"access.grant-widen",
			"access.cimd-host-add",
			"access.exposure-enable",
		],
	});
	for (const kind of [
		"mcp.enable",
		"host.register",
		"sms.host-confirm",
		"mobile.pair",
		"tool.call",
		"access.v1",
		"admin.v2",
		"ADMIN.V1",
		"constructor",
		"__proto__",
		"",
	])
		expect(outcome(kind), kind).toBe("KIND_UNKNOWN");
	expect(
		["ROUTE_UNAVAILABLE", "ROUTE_UNKNOWN", "KIND_UNAVAILABLE", "KIND_UNKNOWN"].map((code) =>
			deviceApiError(new AuthzError(code as ConstructorParameters<typeof AuthzError>[0])),
		),
	).toEqual(["NOT_FOUND", "NOT_FOUND", "INVALID_REQUEST", "INVALID_REQUEST"]);
});

it("has no scheduling route that could approve, reschedule or send", () => {
	const item = "/api/v1/scheduling/outbox/01JAZ3W3B6Q8M2V0G5T9K4X7RH";
	for (const target of [
		"/api/v1/scheduling",
		"/api/v1/scheduling/",
		"/api/v1/scheduling/notice/",
		"/api/v1/scheduling/outbox/",
		"/api/v1/scheduling/outbox//cancel",
		item,
		`${item}/`,
		`${item}/approve`,
		`${item}/reschedule`,
		`${item}/send`,
		`${item}/cancel/`,
		`${item}/cancel/now`,
		`${item}/cancel?force=1`,
	])
		for (const method of METHODS)
			expect(decideDeviceRequest(strongest, method, target), `${method} ${target}`).toBe(
				"NOT_FOUND",
			);
});

import { readFileSync } from "node:fs";
import { OAUTH_RELAY_ROUTES } from "@draftyak/protocol/oauth-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_API_ROUTE_DESCRIPTORS } from "../../../src/api/router.ts";
import {
	dispatchGmailFlow,
	dispatchGmailRelay,
	GMAIL_FLOW_REQUEST_BYTES,
	gmailRelayAnswer,
	gmailRelayBytes,
	gmailRelayRoute,
	hasGmailFlowBody,
	isGmailRelay,
	readGmailRelay,
} from "../../../src/channels/gmail/connection/flow-routes.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { MAILBOX, REDIRECT } from "./google-fixture.ts";
import {
	CLIENT,
	CODE,
	NEW_ACCOUNT,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

const START = "/api/v1/accounts/gmail/flow/start";
const CURRENT = "/api/v1/accounts/gmail/flow/current";
const CANCEL = "/api/v1/accounts/gmail/flow/cancel";
let s: SignInFixture;
beforeEach(async () => {
	s = await signInFixture();
});
afterEach(async () => {
	await s.close();
});

const bytes = (value: unknown): Uint8Array =>
	Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
function call(method: string, path: string, body?: unknown, peer = s.device.peer) {
	const response = dispatchGmailFlow(
		() => s.signIn,
		peer,
		method,
		path,
		body === undefined ? undefined : bytes(body),
	);
	if (response === undefined) throw new Error("Not a flow route");
	return { status: response.status, value: JSON.parse(Buffer.from(response.body).toString()) };
}
const refusal = (status: number, code: string) => ({ status, value: { code } });

describe("start, current and cancel on the hub API", () => {
	it("starts a flow, shows it and ends it", () => {
		expect(call("GET", CURRENT)).toEqual(refusal(404, "NOT_FOUND"));
		const started = call("POST", START, { ...NEW_ACCOUNT, alias: "work" });
		expect(started).toMatchObject({
			status: 200,
			value: { phase: "awaiting-client", alias: "work", mode: "full", reason: null },
		});
		expect(call("GET", CURRENT)).toEqual(started);
		expect(call("POST", START, NEW_ACCOUNT)).toEqual(refusal(503, "UNAVAILABLE"));
		const { id } = started.value;
		expect(call("POST", CANCEL, { flowId: newId() })).toEqual(refusal(404, "NOT_FOUND"));
		const cancelled = call("POST", CANCEL, { flowId: id });
		expect(cancelled).toMatchObject({
			status: 200,
			value: { id, phase: "failed", reason: "cancelled", cleanup: "none" },
		});
		expect(call("GET", CURRENT)).toEqual(cancelled);
		expect(call("POST", START, NEW_ACCOUNT).status).toBe(200);
	});

	it("shows nothing secret at any step", async () => {
		await s.signInAs();
		const text = JSON.stringify(call("GET", CURRENT).value);
		expect(text).toContain(MAILBOX);
		expect(text).not.toMatch(/DYTEST-(?:client-secret|code|access|refresh)|verifier|state/);
	});

	it.each([
		["another method", "PUT", START, NEW_ACCOUNT],
		["a start without a body", "POST", START, undefined],
		["a question with a body", "GET", CURRENT, {}],
		["broken JSON", "POST", START, "{"],
		["a repeated member", "POST", START, '{"mode":"full","mode":"full"}'],
		["an unknown member", "POST", START, { ...NEW_ACCOUNT, clientSecret: "DYTEST" }],
		[
			"a body over the limit",
			"POST",
			START,
			JSON.stringify(NEW_ACCOUNT).padEnd(GMAIL_FLOW_REQUEST_BYTES + 1),
		],
		["a flow id of another form", "POST", CANCEL, { flowId: "1" }],
	])("refuses %s", (_name, method, path, body) => {
		expect(call(method, path, body)).toEqual(refusal(400, "INVALID_REQUEST"));
		expect(call("GET", CURRENT)).toEqual(refusal(404, "NOT_FOUND"));
	});

	it("asks for a confirmed administrator device each time", async () => {
		const second = s.secondDevice();
		const { id } = call("POST", START, NEW_ACCOUNT).value;
		expect(call("GET", CURRENT, undefined, second.peer)).toEqual(refusal(404, "NOT_FOUND"));
		expect(call("POST", CANCEL, { flowId: id }, second.peer)).toEqual(refusal(404, "NOT_FOUND"));
		s.revoke(second);
		expect(call("GET", CURRENT, undefined, second.peer)).toEqual(refusal(403, "FORBIDDEN"));
		expect(call("GET", CURRENT, undefined, { ...s.device.peer })).toEqual(
			refusal(403, "FORBIDDEN"),
		);
		expect(call("GET", CURRENT).value).toMatchObject({ id, phase: "awaiting-client" });
	});

	it("leaves every other path to its own handler", () => {
		for (const path of ["/api/v1/accounts", `${START}/`, `${START}?mode=full`, `${CURRENT}x`])
			expect(
				dispatchGmailFlow(() => s.signIn, s.device.peer, "GET", path, undefined),
			).toBeUndefined();
		expect(
			[START, CANCEL, CURRENT, "/api/v1/accounts"].map((path) => hasGmailFlowBody("POST", path)),
		).toEqual([true, true, false, false]);
		expect(hasGmailFlowBody("GET", START)).toBe(false);
	});

	it("answers with a fixed code when the service is unavailable", async () => {
		await s.signIn.close();
		expect(call("GET", CURRENT)).toEqual(refusal(503, "UNAVAILABLE"));
	});
});

interface ObjectSchema {
	readonly properties: Readonly<
		Record<string, { readonly minimum?: number; readonly maximum?: number }>
	>;
	readonly required: readonly string[];
}
describe("the API's description of start, current and cancel", () => {
	const API = JSON.parse(readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8"));
	const schema = <T>(name: string): T => API.components.schemas[`draftyak.native.${name}`];

	it("lists each route with its right, limits and refusals", () => {
		const route = (operationId: string, method: string, path: string, body: string | null) => ({
			operationId,
			method,
			path,
			request: { schemaRef: body, maxBytes: body === null ? 0 : 1024 },
			response: { schemaRef: "draftyak.native.GmailFlowStatus", maxBytes: 4096 },
			errors: [
				{ status: 400, code: "INVALID_REQUEST" },
				{ status: 403, code: "FORBIDDEN" },
				{ status: 404, code: "NOT_FOUND" },
				{ status: 503, code: "UNAVAILABLE" },
			],
			security: { nativeOnly: true, capability: "admin" },
		});
		expect(NATIVE_API_ROUTE_DESCRIPTORS.filter(({ path }) => path.includes("gmail"))).toEqual([
			route("startGmailFlow", "POST", START, "draftyak.native.GmailFlowStart"),
			route("getGmailFlow", "GET", CURRENT, null),
			route("cancelGmailFlow", "POST", CANCEL, "draftyak.native.GmailFlowCancel"),
		]);
	});

	it("is in openapi.json with every other route of the list", () => {
		const documented = Object.entries<Record<string, { operationId: string }>>(API.paths).flatMap(
			([path, item]) =>
				Object.entries(item).map(([method, { operationId }]) => [
					operationId,
					method.toUpperCase(),
					path,
				]),
		);
		expect(documented.toSorted()).toEqual(
			NATIVE_API_ROUTE_DESCRIPTORS.map(({ operationId, method, path }) => [
				operationId,
				method,
				path,
			]).toSorted(),
		);
	});

	it("names the bodies as they are taken and answered", () => {
		const values: Record<string, unknown> = {
			mode: "full",
			disclosureVersion: 2,
			alias: "work",
			historyLimitDays: 90,
			accountId: newId(),
		};
		const taken = (body: Record<string, unknown>): boolean => {
			const { status, value } = call("POST", START, body);
			if (status === 200) call("POST", CANCEL, { flowId: value.id });
			return status !== 400;
		};
		const forms = schema<{ oneOf: readonly ObjectSchema[] }>("GmailFlowStart").oneOf;
		expect(forms).toHaveLength(2);
		for (const { properties, required } of forms) {
			const names = Object.keys(properties);
			const body = Object.fromEntries(names.map((name) => [name, values[name]]));
			expect(taken(body)).toBe(true);
			for (const name of names) {
				const { [name]: _, ...rest } = body;
				expect([name, taken(rest)]).toEqual([name, !required.includes(name)]);
				const { minimum, maximum } = properties[name] ?? {};
				if (minimum !== undefined) expect(taken({ ...body, [name]: minimum })).toBe(true);
				if (minimum !== undefined) expect(taken({ ...body, [name]: minimum - 1 })).toBe(false);
				if (maximum !== undefined) expect(taken({ ...body, [name]: maximum })).toBe(true);
				if (maximum !== undefined) expect(taken({ ...body, [name]: maximum + 1 })).toBe(false);
			}
			expect(taken(values)).toBe(false);
		}
		const { id, ...rest } = call("POST", START, NEW_ACCOUNT).value;
		const cancel = schema<ObjectSchema>("GmailFlowCancel");
		expect([Object.keys(cancel.properties), cancel.required]).toEqual([["flowId"], ["flowId"]]);
		const status = schema<ObjectSchema>("GmailFlowStatus");
		expect(Object.keys(status.properties).toSorted()).toEqual(
			Object.keys({ id, ...rest }).toSorted(),
		);
		expect(status.required.toSorted()).toEqual(Object.keys(status.properties).toSorted());
	});
});

describe("the device relay", () => {
	it("serves the contract's own paths and limits", () => {
		expect(OAUTH_RELAY_ROUTES.map(({ path }) => gmailRelayRoute(path))).toEqual([
			"gmail-flow-client",
			"gmail-flow-authorize",
			"gmail-flow-relay",
		]);
		expect(gmailRelayRoute("/device/v1/accounts/gmail/flow/start")).toBeUndefined();
		expect(gmailRelayBytes("gmail-flow-client")).toBe(32_768);
		expect(isGmailRelay({ route: "client" })).toBe(false);
	});

	it("carries a flow from the client to Google's code, and answers within the contract", async () => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const step = (route: Parameters<typeof readGmailRelay>[0], body: unknown) => {
			const sent = bytes(body);
			const request = readGmailRelay(route, sent);
			expect(sent.every((byte) => byte === 0)).toBe(true);
			return JSON.parse(
				gmailRelayAnswer(route, dispatchGmailRelay(s.signIn, s.device.peer, request)).toString(),
			);
		};
		expect(
			step("gmail-flow-client", { flowId, client: CLIENT, redirectUri: REDIRECT }),
		).toMatchObject({ id: flowId, phase: "ready", clientId: CLIENT.clientId });
		const { authorizationUrl, ...rest } = step("gmail-flow-authorize", { flowId });
		expect(rest).toEqual({
			id: flowId,
			expiresAt: s.now().expiresAt,
			remainingMs: s.now().remainingMs,
		});
		const state = new URL(authorizationUrl).searchParams.get("state");
		expect(
			step("gmail-flow-relay", { flowId, state, code: CODE, redirectUri: REDIRECT }),
		).toMatchObject({ id: flowId, phase: "exchanging" });
		await settle();
		expect(s.now()).toMatchObject({ phase: "review", address: MAILBOX });
		expect(s.google.exchange.mock.calls[0]?.[0]).toMatchObject({ client: CLIENT, code: CODE });
	});

	const flowId = newId();
	const client = { flowId, client: CLIENT, redirectUri: REDIRECT };
	it.each([
		["another callback", "gmail-flow-client", { ...client, redirectUri: "https://example.com/" }],
		["another step's body", "gmail-flow-authorize", client],
		["a repeated member", "gmail-flow-authorize", `{"flowId":"${flowId}","flowId":"${flowId}"}`],
		[
			"a body over the step's limit",
			"gmail-flow-authorize",
			JSON.stringify({ flowId }).padEnd(513),
		],
	] as const)("refuses %s and wipes it", (_name, route, body) => {
		const sent = bytes(body);
		expect(() => readGmailRelay(route, sent)).toThrow("INVALID_REQUEST");
		expect(sent.every((byte) => byte === 0)).toBe(true);
	});

	it.each([
		["takes", client],
		["refuses", { ...client, redirectUri: "https://example.com/" }],
	])("leaves no copy of a body it %s", (_name, body) => {
		const decode = vi.spyOn(TextDecoder.prototype, "decode");
		try {
			readGmailRelay("gmail-flow-client", bytes(body));
		} catch {
			/* Refused. */
		}
		const parsed = decode.mock.calls.map(([input]) => Buffer.from(input as Uint8Array));
		decode.mockRestore();
		expect(parsed).toEqual([Buffer.alloc(bytes(body).byteLength)]);
	});

	it("gives no answer outside the contract", () => {
		expect(() => gmailRelayAnswer("gmail-flow-authorize", { id: newId() })).toThrow("UNAVAILABLE");
	});
});

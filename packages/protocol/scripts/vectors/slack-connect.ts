import type { VectorFile } from "../vectors.ts";
import {
	accessCases,
	capCases,
	caseList,
	FLOW_ID,
	type RelayCase,
	type RouteVector,
	viewCases,
} from "./oauth-relay.ts";

type ObjectValue = Record<string, unknown>;

// The wire catalogue, transcribed from the contract independently of src/.
const tokensRoute: RouteVector = {
	id: "tokens",
	method: "POST",
	path: "/device/v1/accounts/slack/flow/tokens",
	role: "device",
	confirmation: "confirmed",
	capability: "admin",
	request: "SlackFlowTokensRequest",
	requestBytes: 8192,
	responseBytes: 8192,
	response: "SlackFlowView",
};
export const routes: readonly RouteVector[] = [tokensRoute];

// Synthetic values only. A digit follows the prefix of a real token, and never of one here.
export const USER_TOKEN = "xoxp-DYTEST-user-token";
export const APP_TOKEN = "xapp-DYTEST-app-token";
export const tokensRequest = (): ObjectValue => ({
	flowId: FLOW_ID,
	userToken: USER_TOKEN,
	appToken: APP_TOKEN,
});
// The answer once Slack has accepted both tokens. Its members are the hub's.
export const flowView = (): ObjectValue => ({ id: FLOW_ID, phase: "review" });
const printable = String.fromCharCode(...Array.from({ length: 94 }, (_, at) => 0x21 + at));

export function valueCases(): RelayCase[] {
	const list = caseList();
	const route = tokensRoute.id;
	const request = (id: string, value: unknown, valid = false): void =>
		list.request(`tokens-${id}`, route, value, valid);
	const received = (id: string, bytes: string | Uint8Array, valid = false): void =>
		list.received(`tokens-received-${id}`, "request", route, bytes, valid);
	const without = (name: string): ObjectValue => {
		const { [name]: _, ...rest } = tokensRequest();
		return rest;
	};

	request("base", tokensRequest(), true);
	for (const [field, label, prefix, token, other] of [
		["userToken", "user", "xoxp-", USER_TOKEN, APP_TOKEN],
		["appToken", "app", "xapp-", APP_TOKEN, USER_TOKEN],
	] as const) {
		for (const [name, value] of [
			["one-character", `${prefix}x`],
			["1024", `${prefix}DYTEST${"x".repeat(1018)}`],
			["1024-quotes", `${prefix}${'"'.repeat(1024)}`],
			["printable", `${prefix}${printable}`],
		] as const)
			request(`${label}-${name}`, { ...tokensRequest(), [field]: value }, true);
		for (const [name, value] of [
			["1025", `${prefix}DYTEST${"x".repeat(1019)}`],
			["empty", ""],
			["prefix-only", prefix],
			["without-prefix", "DYTEST-token"],
			["without-hyphen", `${prefix.slice(0, 4)}DYTEST`],
			["upper-case-prefix", `${prefix.toUpperCase()}DYTEST`],
			["text-before-prefix", `DYTEST-${token}`],
			["quoted", `"${token}"`],
			["of-the-other-kind", other],
			["bot", "xoxb-DYTEST-bot-token"],
			["legacy-workspace", "xoxa-DYTEST-token"],
			["browser", "xoxc-DYTEST-token"],
			["refresh", "xoxe-DYTEST-token"],
			["rotating", `xoxe.${token}`],
			["leading-space", ` ${token}`],
			["trailing-space", `${token} `],
			["leading-line-feed", `\n${token}`],
			["trailing-line-feed", `${token}\n`],
			["trailing-carriage-return", `${token}\r`],
			["trailing-crlf", `${token}\r\n`],
			["leading-tab", `\t${token}`],
			["trailing-tab", `${token}\t`],
			["inner-space", `${prefix}DYTEST token`],
			["nul", `${token}\u0000`],
			["delete", `${token}\u007f`],
			["no-break-space", `${token}\u00a0`],
			["latin", `${token}\u00e9`],
			["zero-width-space", `${token}\u200b`],
			["line-separator", `${token}\u2028`],
			["byte-order-mark", `\ufeff${token}`],
			["fullwidth", `${token}\uff24`],
			["look-alike-prefix", `\u0445${token.slice(1)}`],
			["null", null],
			["number", 5],
			["boolean", true],
			["array", [token]],
			["object", { value: token }],
		] as const)
			request(`${label}-${name}`, { ...tokensRequest(), [field]: value });
		request(`${label}-absent`, without(field));
	}
	for (const [name, flowId] of [
		["lower-case", FLOW_ID.toLowerCase()],
		["25", FLOW_ID.slice(1)],
		["27", `${FLOW_ID}0`],
		["out-of-range", `8${FLOW_ID.slice(1)}`],
		["letter-u", `${FLOW_ID.slice(0, 25)}U`],
		["trailing-space", `${FLOW_ID} `],
		["trailing-line-feed", `${FLOW_ID}\n`],
		["empty", ""],
		["null", null],
		["number", 1],
		["array", [FLOW_ID]],
	] as const)
		request(`flow-${name}`, { ...tokensRequest(), flowId });
	request("flow-absent", without("flowId"));
	for (const [name, value] of [
		["swapped", { ...tokensRequest(), userToken: APP_TOKEN, appToken: USER_TOKEN }],
		["unknown-member", { ...tokensRequest(), extra: true }],
		["bot-member", { ...tokensRequest(), botToken: "xoxb-DYTEST-bot-token" }],
		["null-member", { ...tokensRequest(), botToken: null }],
		["token-as-member", { ...tokensRequest(), [USER_TOKEN]: USER_TOKEN }],
		["nested", { flowId: FLOW_ID, tokens: without("flowId") }],
		["snake-case", { flow_id: FLOW_ID, user_token: USER_TOKEN, app_token: APP_TOKEN }],
		["empty-object", {}],
		["array", Object.values(tokensRequest())],
		["string", USER_TOKEN],
		["number", 1],
		["boolean", true],
		["null", null],
	] as const)
		request(name, value);

	const body = JSON.stringify(tokensRequest());
	const twice = (name: string, value: string, spelled = name): string =>
		body.replace(`"${name}":`, `"${spelled}":${JSON.stringify(value)},"${name}":`);
	for (const [name, text] of [
		["escaped-prefix", body.replace("xoxp-", "\\u0078oxp-").replace("xapp-", "xapp\\u002d")],
		["escaped-names", body.replace("flowId", "\\u0066lowId").replace("appToken", "app\\u0054oken")],
		["spaced", JSON.stringify(tokensRequest(), null, "\t")],
		["other-order", JSON.stringify(Object.fromEntries(Object.entries(tokensRequest()).reverse()))],
	] as const)
		received(name, text, true);
	for (const [name, text] of [
		["escaped-space", body.replace(USER_TOKEN, `${USER_TOKEN}\\u0020`)],
		["escaped-line-feed", body.replace(APP_TOKEN, `${APP_TOKEN}\\n`)],
		["raw-line-feed", body.replace(APP_TOKEN, `${APP_TOKEN}\n`)],
		["repeated-flow", twice("flowId", FLOW_ID)],
		["repeated-user", twice("userToken", USER_TOKEN)],
		["repeated-user-other", twice("userToken", "xoxp-DYTEST-other")],
		["repeated-app", twice("appToken", APP_TOKEN)],
		["repeated-app-escaped", twice("appToken", APP_TOKEN, "\\u0061ppToken")],
		["trailing-text", `${body}x`],
		["trailing-comma", body.replace(/\}$/, ",}")],
		["second-body", `${body}${body}`],
		["byte-order-mark", `\ufeff${body}`],
		["lone-surrogate", body.replace(USER_TOKEN, `${USER_TOKEN}\\ud800`)],
		["proto-member", `{"__proto__":{},${body.slice(1)}`],
		["empty", ""],
		["blank", " "],
	] as const)
		received(name, text);
	received(
		"invalid-utf8",
		Buffer.concat([Buffer.from(body.slice(0, -2)), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]),
	);
	// The longest tokens fit however JSON must escape them, but not with every character escaped.
	const longest = { ...tokensRequest(), userToken: "xoxp-", appToken: "xapp-" };
	const fill = (text: string): string =>
		JSON.stringify(longest).replace(/(xoxp-|xapp-)/g, (prefix) => prefix + text.repeat(1024));
	received("longest-quotes", fill('\\"'), true);
	received("longest-escaped", fill("\\u0078"));

	viewCases(list, route, flowView());
	const nested = (depth: number, open: string, close: string): string =>
		`{"a":${open.repeat(depth - 1)}${close.repeat(depth - 1)}}`;
	for (const [name, text, valid] of [
		["arrays-64", nested(64, "[", "]"), true],
		["arrays-65", nested(65, "[", "]"), false],
		["arrays-4000", nested(4000, "[", "]"), false],
		["objects-64", `${'{"a":'.repeat(63)}{}${"}".repeat(63)}`, true],
		["objects-65", `${'{"a":'.repeat(64)}{}${"}".repeat(64)}`, false],
	] as const)
		list.received(`tokens-view-received-deep-${name}`, "response", route, text, valid);
	capCases(list, tokensRoute, tokensRequest(), flowView());
	return list.cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "slack-connect/routes.json",
		content: {
			format: "draftyak.vectors.slack-connect.v1",
			description:
				"The Slack connection's one device route and its admission cases. A case's peer is the device API's peer form; valid says whether the route admits it.",
			routes,
			cases: accessCases(routes),
		},
	},
	{
		path: "slack-connect/cases.json",
		content: {
			format: "draftyak.vectors.slack-connect.v1",
			description:
				"Request and response cases of the tokens route, with made-up tokens. value is checked as a JSON value, receivedHex as received bytes, and padToBytes as value's compact JSON padded with spaces to that many received bytes; cap cases check a byte length alone. valid says whether the route accepts it.",
			cases: valueCases(),
		},
	},
];

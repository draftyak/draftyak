import { DEVICE_API_ROUTES } from "@draftyak/protocol/device-api";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { HUB_RUNTIME_ROUTES } from "@draftyak/protocol/hub-runtime";
import { OAUTH_RELAY_ROUTES } from "@draftyak/protocol/oauth-relay";
import { OPERATION_AUTHORIZATION_ROUTE } from "../../api/device/authorization-route.ts";
import { NATIVE_API_ROUTE_DESCRIPTORS } from "../../api/router.ts";
import { decideCapability, decideRoute, type PeerFacts } from "../../authz/decide.ts";
import { AuthzError, type AuthzErrorCode, deviceApiError } from "../../authz/errors.ts";

/** Reserved routes have a contract but aren't open to devices; postponed ones are outside the pilot. */
export type DeviceRouteState = "served" | "reserved" | "postponed";
export interface DeviceRouteRow {
	readonly contract:
		| "device-api"
		| "hub-runtime"
		| "oauth-relay"
		| "pairing"
		| "product-api"
		/** What a composed module answers; without one the route knows no operation. */
		| "composition";
	readonly id: string;
	readonly method: string;
	readonly path: string;
	/** `requiredCapability` depends on the operation's kind, which only the handler can read. */
	readonly capability: DeviceCapability | "requiredCapability" | null;
	readonly confirmation: "unpaired" | "known" | "sidecar-bootstrap" | "confirmed";
	readonly state: DeviceRouteState;
}

type States = Readonly<Record<string, DeviceRouteState>>;
const DEVICE_API_STATES: States = {
	status: "served",
	bootstrap: "served",
	"pairing-window": "served",
	"send-review": "served",
	"new-operation": "served",
	"operation-review": "served",
	challenge: "served",
	"send-approval": "served",
	"pair-confirmation": "served",
	login: "postponed",
	consent: "postponed",
	"agent-session": "postponed",
	admin: "served",
	"sync-pause": "served",
	events: "served",
	"device-revocation": "served",
	"recovery-status": "served",
	"recovery-cancel": "served",
	"listener-status": "served",
	"listener-removal": "served",
	"backup-file": "served",
	"backup-part": "served",
	"operation-secret": "served",
	"export-status": "reserved",
	"export-part": "reserved",
	"export-cancel": "reserved",
};
const HUB_RUNTIME_STATES: States = { scheduling: "served", "scheduling-outbox": "served" };
const OAUTH_RELAY_STATES: States = { client: "served", authorize: "served", relay: "served" };
const PRODUCT_API_STATES: States = {
	getOwnerSettings: "served",
	putOwnerSettings: "served",
	pageDevices: "served",
	listPlugins: "served",
	pageAudit: "served",
	pageConversations: "served",
	pageMessages: "served",
	getMessageBody: "served",
	pageAccounts: "served",
	getAccount: "served",
	askForDraft: "served",
	getDraftRun: "served",
	stopDraftRun: "served",
	listAiInstances: "served",
	createAiInstance: "served",
	changeAiInstance: "served",
	removeAiInstance: "served",
	getAiInstanceState: "served",
	getAccountRouting: "served",
	chooseAccountProvider: "served",
	getSchedulingNotice: "served",
	acknowledgeSchedulingNotice: "served",
	pageScheduledSends: "served",
	cancelOutboxItem: "served",
	startGmailFlow: "reserved",
	getGmailFlow: "reserved",
	cancelGmailFlow: "reserved",
	listConversationDrafts: "served",
	getCurrentDraft: "served",
	pageDraftRevisions: "served",
	saveDraftRevision: "served",
	startReplyDraft: "served",
	discardDraft: "served",
	requestDraftSend: "served",
	pageOutboxItems: "served",
	getOutboxItem: "served",
	withdrawProvider: "served",
	stopAutoDraft: "served",
	narrowDeviceCapabilities: "served",
};
// A contract row without a state here stays closed.
const stateOf = (states: States, id: string): DeviceRouteState =>
	(Object.hasOwn(states, id) ? states[id] : undefined) ?? "reserved";

/** Every route the device listener knows. A request outside this list has no route. */
export const DEVICE_ROUTE_ALLOWLIST: readonly DeviceRouteRow[] = Object.freeze(
	[
		...DEVICE_API_ROUTES.map(
			({ id, method, path, capability, confirmation }): DeviceRouteRow => ({
				contract: "device-api",
				id,
				method,
				path,
				capability,
				confirmation,
				state: stateOf(DEVICE_API_STATES, id),
			}),
		),
		...HUB_RUNTIME_ROUTES.map(
			({ id, method, path, capability, confirmation }): DeviceRouteRow => ({
				contract: "hub-runtime",
				id,
				method,
				path,
				capability,
				confirmation,
				state: stateOf(HUB_RUNTIME_STATES, id),
			}),
		),
		...OAUTH_RELAY_ROUTES.map(
			({ id, method, path, capability, confirmation }): DeviceRouteRow => ({
				contract: "oauth-relay",
				id,
				method,
				path,
				capability,
				confirmation,
				state: stateOf(OAUTH_RELAY_STATES, id),
			}),
		),
		...["claim", "reveal"].map(
			(id): DeviceRouteRow => ({
				contract: "pairing",
				id,
				method: "POST",
				path: `/pair/v1/${id}`,
				capability: null,
				confirmation: "unpaired",
				state: "served",
			}),
		),
		...NATIVE_API_ROUTE_DESCRIPTORS.map(
			({ operationId, method, path, security }): DeviceRouteRow => ({
				contract: "product-api",
				id: operationId,
				method,
				path,
				capability: security.capability,
				confirmation: "confirmed",
				state: stateOf(PRODUCT_API_STATES, operationId),
			}),
		),
		{
			contract: "composition" as const,
			...OPERATION_AUTHORIZATION_ROUTE,
			state: "served" as const,
		},
	].map((row) => Object.freeze(row)),
);

// The only routes that take a query string; their handlers parse it.
const QUERY_ROUTES: ReadonlySet<string> = new Set([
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
const PARAMETER = /^(?:<[a-z]+>|\{[A-Za-z]+\})$/;
interface Matcher {
	readonly row: DeviceRouteRow;
	/** Fixed path segments, with undefined standing for one non-empty parameter. */
	readonly segments: readonly (string | undefined)[];
}
const MATCHERS: readonly Matcher[] = DEVICE_ROUTE_ALLOWLIST.map((row) => ({
	row,
	segments: row.path.split("/").map((segment) => (PARAMETER.test(segment) ? undefined : segment)),
}));

function rowsAt(target: string): readonly DeviceRouteRow[] {
	const mark = target.indexOf("?");
	const segments = (mark < 0 ? target : target.slice(0, mark)).split("/");
	return MATCHERS.filter(
		(entry) =>
			(mark < 0 || QUERY_ROUTES.has(entry.row.id)) &&
			entry.segments.length === segments.length &&
			entry.segments.every((expected, index) =>
				expected === undefined ? segments[index] !== "" : segments[index] === expected,
			),
	).map((entry) => entry.row);
}

/** What a route's contract asks of the peer itself, whether or not the route is served. */
export function deviceRouteRefusal(
	peer: PeerFacts,
	row: DeviceRouteRow,
): AuthzErrorCode | undefined {
	if (row.confirmation === "unpaired") return undefined;
	if (row.confirmation !== "confirmed") return decideRoute(peer, row.id);
	if (row.capability === null) return "UNAVAILABLE";
	if (row.capability !== "requiredCapability") return decideCapability(peer, row.capability);
	// Every operation needs approve or admin; the handler applies its exact kind and preset.
	const refusal = decideCapability(peer, "approve");
	return refusal === "CAPABILITY_MISSING" ? decideCapability(peer, "admin") : refusal;
}

const answer = (refusal: AuthzErrorCode | undefined): string | undefined =>
	refusal && deviceApiError(new AuthzError(refusal));

/**
 * The device API error for a request the allowlist refuses, or undefined when a handler may
 * decide it. Nothing in the request body is needed, so nothing of it is read first.
 */
export function decideDeviceRequest(
	peer: PeerFacts,
	method: unknown,
	target: unknown,
): string | undefined {
	if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//"))
		return "FORBIDDEN";
	const rows = rowsAt(target);
	if (!rows.some((row) => row.confirmation === "unpaired")) {
		// Only a known, unrevoked device learns which other routes exist.
		const refusal = answer(decideRoute(peer, "status"));
		if (refusal !== undefined) return refusal;
	}
	const served = rows.filter((row) => row.state === "served");
	if (served.length === 0) return "NOT_FOUND";
	const row = served.find((entry) => entry.method === method);
	return row ? answer(deviceRouteRefusal(peer, row)) : "INVALID_REQUEST";
}
